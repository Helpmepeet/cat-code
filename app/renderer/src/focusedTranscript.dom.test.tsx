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
  const store = createToolCardExpansionStore()
  const tree = await harness.mount(view(complete, false, false, 'focused', store))
  await click(tree.container.querySelector('.focused-fold-head'))
  const step = tree.container.querySelector('.focused-step-head')!
  expect(step.textContent).toContain('Ran bun test src/loader')
  await click(step)
  const body = tree.container.querySelector('.focused-box')!
  expect(body.textContent).toContain('12 pass')
  expect(body.textContent).not.toContain('bun test src/loader')
  expect([...body.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual(['Copy command', 'Copy output'])
  // A second command is a step of its own, and the opened one stays open.
  const second: NestedTranscriptRow = { ...tool, id: 'tool-2', toolUseId: 'call-2', input: { command: 'bun test src/other' } }
  await tree.render(view([...work.slice(0, 4), second, ...complete.slice(4)], false, false, 'focused', store))
  const heads = [...tree.container.querySelectorAll('.focused-step-head')]
  expect(heads.map(head => head.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
  expect(heads[1]?.textContent).toContain('Ran bun test src/other')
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

test('a long run of calls bounds its mounted steps and still reveals one far away', async () => {
  const tools: NestedTranscriptRow[] = Array.from({ length: 300 }, (_, index) => ({
    ...tool, id: `tool-${index}`, toolUseId: `call-${index}`, input: { command: `printf check-${index}` },
  }))
  const rows = [user, text('update', 'Checking commands.'), ...tools]
  const store = createToolCardExpansionStore()
  const sheet = document.createElement('style')
  sheet.textContent = '.focused-test-scroll { overflow-y: auto; }'
  document.head.append(sheet)
  const tree = await harness.mount(<div className="focused-test-scroll">{view(rows, true, false, 'focused', store)}</div>)
  try {
    expect(tree.container.querySelector('.focused-fold-head')?.textContent).toContain('ran 300')
    const mounted = tree.container.querySelectorAll('.focused-step').length
    expect(mounted).toBeGreaterThan(0)
    expect(mounted).toBeLessThanOrEqual(80)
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
  expect(step.querySelector('.focused-line-bad')?.textContent).toBe('1 of 1 failed')
  expect(step.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.querySelector('.focused-box')).toBeNull()
  await click(step)
  expect(tree.container.querySelector('.focused-box')?.textContent).toContain('1 fail')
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
  expect(tree.container.querySelector('.focused-child-calls .focused-meta')?.textContent).toBe('Failed')
})

test('reasoning stops reading as live once the answer has started outside the work', async () => {
  const answer = { ...text('answer', 'The loader is fixed.'), phase: 'final_answer' } as NestedTranscriptRow
  const tree = await harness.mount(view([user, thinking], true))
  expect(tree.container.querySelector('.focused-reasoning')?.hasAttribute('data-live')).toBe(true)
  await tree.render(view([user, thinking, answer], true))
  expect(tree.container.querySelector('.focused-reasoning')?.hasAttribute('data-live')).toBe(false)
})

test('reasoning is one line that opens to all of it', async () => {
  const thoughts: NestedTranscriptRow = { ...source('thoughts'), kind: 'thinking', content: 'Tracing the `loader`.\n\nThe second walk is wasted.' } as NestedTranscriptRow
  const tree = await harness.mount(view([user, thoughts, tool], true))
  const head = tree.container.querySelector('.focused-reasoning-head')!
  expect(head.getAttribute('aria-expanded')).toBe('false')
  expect(head.textContent).toBe('Tracing the loader. · The second walk is wasted.')
  expect(tree.container.querySelector('.focused-reasoning-text')).toBeNull()
  await click(head)
  expect(tree.container.querySelector('.focused-reasoning-text')?.textContent).toContain('The second walk is wasted.')
  await click(head)
  expect(tree.container.querySelector('.focused-reasoning-text')).toBeNull()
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
  if (lifecycle === 'nonblocking') {
    expect(tree.container.textContent).not.toContain(question.question)
    frames.push(answered)
    await tree.render(render(true))
  }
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
  if (lifecycle === 'blocking') frames.push(answered)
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
  expect(tree.container.querySelector('.focused-step-head .focused-tool-icon')?.getAttribute('data-tone')).toBe('computer')
  const calls = [...tree.container.querySelectorAll('.focused-step-head')].map(row => row.textContent ?? '')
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

const changed = (id: string, path: string, lines: string[]) => ({ ...source(id), kind: 'tool-use', toolUseId: id, toolName: 'Edit', toolFamily: 'edit',
  input: { file_path: path }, status: 'success', agentCompletion: null,
  result: { content: 'ok', isError: false, diff: { filePath: path, hunks: [{ oldStart: 1, oldLines: lines.filter(line => line[0] !== '+').length, newStart: 1, newLines: lines.filter(line => line[0] !== '-').length, lines }] } } }) as unknown as NestedTranscriptRow

test('a finished turn lists what it left changed under the answer, beside the copy button', async () => {
  const edits = [changed('first', '/repo/a.ts', ['-one', '+two']), changed('second', '/repo/a.ts', ['-two', '+three']),
    changed('tried', '/repo/b.ts', ['-x', '+y']), changed('undone', '/repo/b.ts', ['-y', '+x'])]
  const live = await harness.mount(view([user, ...edits], true))
  expect(live.container.querySelector('.focused-end-files')).toBeNull()
  await live.unmount()
  const done = await harness.mount(view([user, ...edits, text('answer', 'Done.'), result]))
  expect(done.container.querySelector('.focused-fold-head')?.textContent).toBe('Edited a file 1m 44s')
  const files = done.container.querySelector<HTMLElement>('.focused-end-files')!
  const entries = [...done.container.querySelectorAll('[data-transcript-entry]')]
  expect(entries[entries.findIndex(entry => entry.contains(files)) - 1]?.textContent).toContain('Done.')
  // b.ts was put back, so it is not a change.
  expect([...files.querySelectorAll('.focused-line-head')].map(line => line.textContent)).toEqual(['±a.ts+1−1'])
  expect(done.container.querySelectorAll('[aria-label="Copy response"]')).toHaveLength(1)
  expect(files.querySelector('[aria-label="Copy response"]')).not.toBeNull()
  await click(files.querySelector('.focused-line-head'))
  expect([...files.querySelectorAll('.focused-diff-row')].map(line => line.textContent)).toEqual(['−one', '+three'])
  expect(files.textContent).not.toContain('Open')
})

test('files that share a name show their folder, and a long list folds in place', async () => {
  const names = ['/repo/a/index.ts', '/repo/b/index.ts', ...Array.from({ length: 9 }, (_, index) => `/repo/part-${index}.ts`)]
  const tree = await harness.mount(view([user, ...names.map(path => changed(path, path, ['+a'])), text('answer', 'Done.'), result]))
  const lines = () => [...tree.container.querySelectorAll('.focused-end-files .focused-line-text')].map(line => line.textContent)
  expect(lines()).toEqual(['a/index.ts', 'b/index.ts', 'part-0.ts', 'part-1.ts', 'part-2.ts', 'part-3.ts', 'part-4.ts'])
  const more = tree.container.querySelector('.focused-lines-more')!
  expect(more.textContent).toBe('4 more')
  await click(more)
  expect(lines()).toHaveLength(11)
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

test('a step opened while working stays open when the turn finishes', async () => {
  const store = createToolCardExpansionStore()
  const other = { ...tool, id: 'tool-2', toolUseId: 'call-2', input: { command: 'bun test src/other' } } as NestedTranscriptRow
  const tree = await harness.mount(view([user, tool, other], true, false, 'focused', store))
  await click(tree.container.querySelector('.focused-step-head'))
  await tree.render(view([user, tool, other, text('answer', 'Fixed.'), result], false, false, 'focused', store))
  const heads = () => [...tree.container.querySelectorAll<HTMLElement>('.focused-step-head')]
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
  await click(heads()[0]!)
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
})

const scriptOf = (calls: { id: string; name: string; input: Record<string, unknown>; content?: string; diff?: unknown; failed?: boolean }[], cell: Record<string, unknown> = {}) => {
  const children = calls.map(call => ({ ...source(call.id), kind: 'tool-use', parentToolUseId: 'cell', toolUseId: call.id, toolName: call.name, codeMode: { cellId: 'cell', generation: 'g' },
    toolFamily: call.name.toLowerCase(), input: call.input, status: call.failed ? 'error' : 'success', agentCompletion: null, result: { content: call.content ?? '', isError: !!call.failed, diff: call.diff ?? null, durationMs: 3200 } }))
  return { ...source('cell'), kind: 'tool-use', toolUseId: 'cell', toolName: 'REPL', toolFamily: 'other', input: { description: 'Fix the loader', code: '' }, status: 'success', agentCompletion: null, children,
    result: { content: '', isError: false, diff: null, codeMode: { kind: 'code-mode', cellId: 'cell', generation: 'g', description: 'Fix the loader', code: '', status: 'completed', output: '', changedFiles: [], ...cell,
      calls: calls.map(call => ({ toolUseId: call.id, name: call.name, input: call.input, status: call.failed ? 'failed' : 'completed', ...(call.failed ? { error: call.content } : {}) })) } } } as unknown as NestedTranscriptRow
}
const edited = { filePath: '/repo/a.ts', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-one', '+two'] }] }

test('a Script lists its work in order; a line opens to what came back, and the title closes it all', async () => {
  const script = scriptOf([
    { id: 'r', name: 'Read', input: { file_path: '/repo/a.ts', offset: 3, limit: 2 }, content: '3\tconst a = 1\n4\tconst b = 2' },
    { id: 'e', name: 'Edit', input: { file_path: '/repo/a.ts' }, diff: edited },
    { id: 'b', name: 'Bash', input: { command: 'cd /repo && bun test ./a.test.ts 2>&1 | tail -5' }, content: '$ bun test\n 45 pass\n 1 fail\nRan 46 tests' },
  ])
  const tree = await harness.mount(view([user, script], true))
  const lines = () => [...tree.container.querySelectorAll<HTMLElement>('.focused-line')]
  expect(lines().map(line => line.querySelector('.focused-line-head')?.textContent)).toEqual(['≡Read a.ts 3–43s', '±a.ts+1−1', '$bun test ./a.test.ts1 of 46 failed3s'])
  await click(lines()[2]!.querySelector('button'))
  const box = lines()[2]!.querySelector('.focused-box')!
  expect(box.querySelector('.focused-box-lines')?.textContent).toBe(' 45 pass 1 failRan 46 tests')
  expect([...box.querySelectorAll('.focused-copy')].map(button => button.getAttribute('aria-label'))).toEqual(['Copy command', 'Copy output'])
  await click(lines()[0]!.querySelector('button'))
  // The file's lines, without numbers beside them.
  expect(lines()[0]!.querySelector('.focused-box-lines')?.textContent).toBe('const a = 1const b = 2')
  const head = tree.container.querySelector('.focused-step-head')!
  await click(head)
  expect(lines()).toHaveLength(0)
  expect(head.textContent).toBe('Fix the loader+1−11 file, 1 command1 failed')
  await click(head)
  expect(tree.container.querySelectorAll('.focused-box')).toHaveLength(2)
})

test('copying takes the whole output, including lines the box leaves out', async () => {
  const copied: string[] = []
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value) } } })
  try {
    const script = scriptOf([{ id: 'b', name: 'Bash', input: { command: 'cd /repo && bun run build 2>&1' }, content: '$ bun run build\nbuilt' }])
    const tree = await harness.mount(view([user, script], true))
    await click(tree.container.querySelector('.focused-line-head'))
    await click(tree.container.querySelector('[aria-label="Copy output"]'))
    await click(tree.container.querySelector('[aria-label="Copy command"]'))
    expect(copied).toEqual(['$ bun run build\nbuilt', 'cd /repo && bun run build 2>&1'])
    expect(tree.container.querySelectorAll('.focused-copy[data-copied]')).toHaveLength(2)
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})

test('a Script that only read stays one line; one that broke says where it stopped', async () => {
  const reading = await harness.mount(view([user, scriptOf([{ id: 'r', name: 'Read', input: { file_path: '/repo/a.ts' }, content: '1\tx' }])], true))
  expect(reading.container.querySelector('.focused-step-head')?.getAttribute('aria-expanded')).toBe('false')
  expect(reading.container.querySelector('.focused-line')).toBeNull()
  await reading.unmount()
  const broken = await harness.mount(view([user, scriptOf([{ id: 'e', name: 'Edit', input: { file_path: '/repo/a.ts' }, diff: edited }], { status: 'failed', error: 'Exact anchor not found in the file.' })], true))
  expect(broken.container.querySelector('.focused-step-ending')?.textContent).toBe('Stopped partway after changing 1 file Exact anchor not found in the file.')
})

test('a long Script folds its quiet lines in place and keeps a failure in view', async () => {
  const calls = Array.from({ length: 14 }, (_, index) => ({ id: 'c' + index, name: 'Bash', input: { command: 'make part-' + index }, content: index === 11 ? 'boom' : 'ok', failed: index === 11 }))
  const tree = await harness.mount(view([user, scriptOf(calls)], true))
  const shown = () => [...tree.container.querySelector('.focused-lines')!.children].map(node => node.matches('button') ? node.textContent : node.querySelector('code')?.textContent)
  expect(shown()).toEqual([...Array.from({ length: 7 }, (_, index) => 'make part-' + index), '4 more', 'make part-11', 'make part-12', 'make part-13'])
  await click(tree.container.querySelector('.focused-lines-more'))
  expect(shown()).toEqual(Array.from({ length: 14 }, (_, index) => 'make part-' + index))
})

test('agents asked together share one step with a line each', async () => {
  const agent = (id: string, description: string, status: 'success' | 'pending') => ({ ...source(id), messageId: 'crew', kind: 'tool-use', toolUseId: id, toolName: 'Agent', toolFamily: 'agent',
    input: { description }, status, agentCompletion: null, result: status === 'success' ? { content: 'ok', isError: false, diff: null, agentName: 'Ada', agentId: id } : null }) as unknown as NestedTranscriptRow
  const tree = await harness.mount(view([user, agent('one', 'Review the loader', 'success'), agent('two', 'Check the tests', 'pending')], true))
  expect(tree.container.querySelectorAll('.focused-step')).toHaveLength(1)
  expect(tree.container.querySelector('.focused-step-text')?.textContent).toBe('Asking 2 agents')
  expect([...tree.container.querySelectorAll('.focused-line .focused-line-text')].map(node => node.textContent)).toEqual(['Review the loader', 'Check the tests'])
  expect([...tree.container.querySelectorAll('.focused-line .focused-line-result')].map(node => node.textContent)).toEqual(['Done', 'Running'])
})

test('a declined command says so instead of claiming it ran', async () => {
  const refused = { ...tool, status: 'error', input: { command: 'git push --force' }, result: { content: 'Denied by user', isError: true, diff: null } } as NestedTranscriptRow
  const tree = await harness.mount(view([user, refused], true))
  const step = tree.container.querySelector('.focused-step')!
  expect(step.textContent).toBe('git push --forceDeclined')
  expect(step.querySelector('button')).toBeNull()
  const invalid = { ...refused, result: { content: '<tool_use_error>InputValidationError: missing field</tool_use_error>', isError: true, diff: null } } as NestedTranscriptRow
  await tree.render(view([user, invalid], true))
  expect(tree.container.querySelector('.focused-step-text')?.textContent).toBe('git push --force')
})

test('a large output shows its part, and copies all of it from the saved file', async () => {
  const copied: string[] = [], released: string[] = []
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard'), bridge = Object.getOwnPropertyDescriptor(window, 'catcode')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value) } } })
  Object.defineProperty(window, 'catcode', { configurable: true, value: {
    prepareFilePreview: async (_id: string, path: string) => ({ ok: true, descriptor: { id: 'saved', path, kind: 'text', revision: 1, text: 'every line of it' } }),
    releaseFilePreview: (id: string) => { released.push(id) },
  } })
  try {
    const content = '<persisted-output>\nOutput too large (5.1MB). Full output saved to: /x/tool-results/a.txt\n\nPreview (first 2KB):\nfirst line\n...\n</persisted-output>'
    const opened: string[] = []
    const opener = (async (_session: string, path: string) => { opened.push(path); return { ok: true } }) as never
    const command = 'python3 - <<EOF\nprint(1)\nEOF'
    const script = scriptOf([{ id: 'b', name: 'Bash', input: { command }, content }])
    const tree = await harness.mount(<FilePaneContext.Provider value={opener}>{view([user, script], true)}</FilePaneContext.Provider>)
    await click(tree.container.querySelector('.focused-line-head'))
    expect(tree.container.querySelector('.focused-box-lines')?.textContent).toBe('first line')
    await click(tree.container.querySelector('[aria-label="Copy output"]'))
    await click(tree.container.querySelector('[aria-label="Copy command"]'))
    expect(copied).toEqual(['every line of it', command])
    expect(released).toEqual(['saved'])
    await click([...tree.container.querySelectorAll('button')].find(button => button.textContent === 'Open full output') ?? null)
    expect(opened).toEqual(['/x/tool-results/a.txt'])
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else Reflect.deleteProperty(navigator, 'clipboard')
    if (bridge) Object.defineProperty(window, 'catcode', bridge); else Reflect.deleteProperty(window, 'catcode')
  }
})

test('a growing step never folds away what the reader opened', async () => {
  const store = createToolCardExpansionStore()
  const calls = (count: number, failing = -1) => Array.from({ length: count }, (_, index) => ({ id: 'c' + index, name: 'Bash', input: { command: 'make part-' + index }, content: 'out ' + index, failed: index === failing }))
  const render = (count: number, failing?: number) => view([user, scriptOf(calls(count, failing))], true, false, 'focused', store)
  const tree = await harness.mount(render(9))
  await click([...tree.container.querySelectorAll('.focused-line-head')][8]!)
  await tree.render(render(12))
  expect(tree.container.querySelector('.focused-box')?.textContent).toContain('out 8')
  const more = () => tree.container.querySelector('.focused-lines-more')
  expect(more()?.textContent).toBe('3 more')
  await click(more())
  expect(more()).toBeNull()
  await tree.render(render(14))
  expect(more()).toBeNull()
  // A failure that splits the lines differently folds nothing the reader revealed.
  await tree.render(render(14, 9))
  const shown = [...tree.container.querySelectorAll('.focused-line code')].map(node => node.textContent)
  expect(shown).toContain('make part-10')
  expect(shown).toContain('make part-11')
})

test('a closed step still says what went wrong inside it', async () => {
  const reading = scriptOf([{ id: 'r', name: 'Read', input: { file_path: '/repo/a.ts' }, content: 'File was not found', failed: true }])
  const tree = await harness.mount(view([user, reading], true))
  const head = () => tree.container.querySelector('.focused-step-head')!
  expect(head().getAttribute('aria-expanded')).toBe('false')
  expect(head().textContent).toContain('1 failed')
  await tree.unmount()
  const agent = (id: string, status: string) => ({ ...source(id), messageId: 'crew', kind: 'tool-use', toolUseId: id, toolName: 'Agent', toolFamily: 'agent',
    input: { description: id }, status, agentCompletion: null, result: { content: 'x', isError: status === 'error', diff: null } }) as unknown as NestedTranscriptRow
  const crew = await harness.mount(view([user, agent('one', 'success'), agent('two', 'error')], true))
  await click(crew.container.querySelector('.focused-step-head'))
  expect(crew.container.querySelector('.focused-step-head')?.textContent).toContain('1 failed')
})
