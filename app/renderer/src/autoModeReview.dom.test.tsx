import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { AutoModeReviewMark } from './AutoModeReviewMark.js'
import { TranscriptRowsView } from './TranscriptView.js'
import { TranscriptModeContext } from './transcriptMode.js'
import { ToolCardStyleContext } from './toolCardStyle.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import type { NestedTranscriptRow } from './transcriptProjector.js'
import { AUTO_MODE_REJECTION_PREFIX, type AutoModeReview } from '../../../src/app-runtime/autoModeReviewContract.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterEach(async () => { await harness.unmountAll() })
afterAll(async () => { await harness.teardown() })
const reason = 'The user authorized this exact operation.'
const review: AutoModeReview = { type: 'tool.review', toolUseId: 'a', attemptId: 'attempt-a', startedAt: 1000, completedAt: 13000, outcome: 'allowed', reason }
const source = (id: string) => ({ id, sessionId: 'review', messageId: id, frameId: id, blockIndex: 0, parentToolUseId: null, children: [] })
const tool = (id: string, evidence?: AutoModeReview, toolName = 'Bash'): Extract<NestedTranscriptRow, { kind: 'tool-use' }> => ({ ...source(id), kind: 'tool-use', toolUseId: id, toolName, toolFamily: toolName === 'Read' ? 'read' : 'bash', input: toolName === 'Read' ? { file_path: `/repo/${id}.ts` } : { command: `echo ${id}` }, status: 'success', result: { content: 'Raw output stays intact', isError: false, diff: null }, agentCompletion: null, autoModeReview: evidence })
async function click(element: Element | null) { expect(element).not.toBeNull(); await act(async () => { (element as HTMLElement).click() }) }

test('a held review shows retry progress until the decision arrives', async () => {
  const retry: AutoModeReview = { ...review, outcome: 'reviewing', reason: undefined, completedAt: undefined,
    reviewer: { kind: 'contextual', version: 'fixture', retryAttempt: 2 } }
  const tree = await harness.mount(<AutoModeReviewMark review={retry} />)
  expect(tree.container.textContent).toBe('Retry 1')
  expect(tree.container.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toContain('attempt 2')
  await tree.render(<AutoModeReviewMark review={review} />)
  expect(tree.container.textContent).not.toContain('Retry')
  expect(tree.container.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Command reviewed for 12s')
})

for (const mode of ['full', 'focused'] as const) for (const style of ['cards', 'lines'] as const) {
  test(`${mode}/${style} shows the review mark and output without approval prose`, async () => {
    const rows: NestedTranscriptRow[] = [
      { ...source('user'), kind: 'user-text', role: 'user', content: 'Run the command', isReplay: false },
      tool('a', review), tool('fast'),
    ]
    const tree = await harness.mount(<TranscriptModeContext.Provider value={{ mode, setMode() {} }}><ToolCardStyleContext.Provider value={{ style, setStyle() {} }}><ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}><TranscriptRowsView rows={rows} turnLive /></ToolsExpandedContext.Provider></ToolCardStyleContext.Provider></TranscriptModeContext.Provider>)
    if (mode === 'focused') await click(tree.container.querySelector('.focused-step-head'))
    expect(tree.container.textContent).toContain('Raw output stays intact')
    expect(tree.container.textContent).not.toContain(reason)
    const mark = [...tree.container.querySelectorAll('.auto-mode-review')].find(node => node.closest('button')?.textContent?.includes('echo a'))!
    expect(mark.getAttribute('aria-label')).toBe('Command reviewed for 12s')
    expect(mark.closest('button')?.querySelector('[aria-label="done"]')).toBeNull()
    expect(mark.querySelector('svg')?.getAttribute('width')).toBe('13')
    expect(mark.hasAttribute('title')).toBe(false)
    await act(async () => { mark.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    const tooltip = document.body.querySelector('[role="tooltip"]')!
    expect(tooltip.textContent).toBe('Command reviewed for 12s')
    expect(tooltip.parentElement).toBe(document.body)
    expect(tooltip.textContent).not.toContain(reason)
    await act(async () => { window.dispatchEvent(new Event('scroll')) })
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
  })
}

test('each Focused step carries its own review, and a block takes its icon', async () => {
  let rows: NestedTranscriptRow[] = [{ ...source('user'), kind: 'user-text', role: 'user', content: 'Run commands', isReplay: false }, tool('a', review), tool('fast'), tool('b', { ...review, toolUseId: 'b', attemptId: 'b', completedAt: 20000 })]
  const view = () => <TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}><TranscriptRowsView rows={rows} turnLive /></TranscriptModeContext.Provider>
  const tree = await harness.mount(view())
  const marks = () => [...tree.container.querySelectorAll('.focused-step-head')].map(head => head.querySelector('.auto-mode-review'))
  expect(marks().map(mark => mark !== null)).toEqual([true, false, true])
  rows = [...rows.slice(0, 3), { ...tool('b', { ...review, toolUseId: 'b', attemptId: 'b', completedAt: 10000, outcome: 'blocked' }), status: 'error', result: { content: 'Denied', isError: true, diff: null } } as NestedTranscriptRow]
  await tree.render(view())
  const mark = marks()[2]!
  expect(mark.getAttribute('aria-label')).toBe('Command blocked after 9s')
  expect(mark.getAttribute('data-outcome')).toBe('blocked')
  expect(mark.closest('.focused-step-gutter')).not.toBeNull()
})

test('grouped reads show aggregate and member review marks without approval prose', async () => {
  const rows = [tool('a', review, 'Read'), tool('b', undefined, 'Read')]
  const tree = await harness.mount(<ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}><TranscriptRowsView rows={rows} /></ToolsExpandedContext.Provider>)
  expect(tree.container.querySelectorAll('.auto-mode-review')).toHaveLength(2)
  expect(tree.container.textContent).not.toContain(reason)
})

test('pending and inconclusive shields are empty, and keyboard focus opens an immediate non-native tooltip', async () => {
  const tree = await harness.mount(<AutoModeReviewMark review={{ ...review, outcome: 'reviewing', completedAt: undefined, reason: undefined }} />)
  let mark = tree.container.querySelector<HTMLElement>('.auto-mode-review')!
  expect(mark.querySelectorAll('path')).toHaveLength(1)
  await act(async () => { mark.focus() })
  expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Reviewing command')
  await tree.render(<AutoModeReviewMark review={{ ...review, outcome: 'inconclusive', reason: undefined }} />)
  mark = tree.container.querySelector<HTMLElement>('.auto-mode-review')!
  expect(mark.querySelectorAll('path')).toHaveLength(1)
  expect(mark.getAttribute('aria-label')).toBe('Auto mode review ended without a decision')
  await tree.unmount()
  expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
})

test('blocked reasons replace only exact duplicate denial output in both views', async () => {
  const reason = 'This operation was not authorized.'
  const wrapped = AUTO_MODE_REJECTION_PREFIX + reason
  const raw = `${wrapped} Additional guidance stays visible.`
  const blocked = (content: string) => ({ ...tool('a', { ...review, outcome: 'blocked', reason }), status: 'error' as const, result: { content, isError: true, diff: null } })
  for (const mode of ['full', 'focused'] as const) {
    const view = (content: string) => <TranscriptModeContext.Provider value={{ mode, setMode() {} }}><TranscriptRowsView rows={[blocked(content)]} turnLive /></TranscriptModeContext.Provider>
    const tree = await harness.mount(view(raw))
    if (mode === 'focused') {
      // The reason reads without a click, and the raw result is one click away.
      expect(tree.container.querySelector('.focused-step-why')?.textContent).toBe(reason)
      await click(tree.container.querySelector('.focused-step-head'))
      expect(tree.container.querySelector('.focused-box')?.textContent).toContain('Additional guidance stays visible.')
      await tree.unmount()
      continue
    }
    const field = tree.container.querySelector('.auto-mode-review-field')!
    expect(field.textContent).toBe(`Blocked by Auto mode${reason}`)
    expect(field.querySelectorAll('svg path')).toHaveLength(2)
    expect(field.nextElementSibling?.textContent).toContain(raw)
    await tree.render(view(wrapped))
    const duplicate = tree.container.querySelector('.auto-mode-review-field')!
    expect(duplicate.textContent).toBe(`Blocked by Auto mode${reason}`)
    expect(duplicate.nextElementSibling).toBeNull()
    await tree.unmount()
  }
})

test('a pending review keeps the tool output visible', async () => {
  const evidence = { ...review, outcome: 'reviewing' as const, reason: undefined, completedAt: undefined }
  const tree = await harness.mount(<ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}><TranscriptRowsView rows={[tool('a', evidence)]} /></ToolsExpandedContext.Provider>)
  expect(tree.container.textContent).toContain('Raw output stays intact')
  expect(tree.container.querySelector('[aria-label="Reviewing command"]')).not.toBeNull()
})

for (const [outcome, label, verdict, scriptStopped] of [
  ['asking', 'Auto mode requested your decision', undefined],
  ['inconclusive', 'Auto mode review ended without a decision', undefined],
  ['inconclusive', 'Action held after Auto mode review', 'allow'],
  ['inconclusive', 'Script stopped because the permission mode changed.', undefined, true],
] as const) {
  test(`${label} appears above unchanged output`, async () => {
    const evidence: AutoModeReview = { ...review, outcome, reason: scriptStopped ? label : reason,
      ...(verdict && { reviewer: { kind: 'contextual', version: 'fixture', verdict } }) }
    const tree = await harness.mount(<ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}><TranscriptRowsView rows={[tool('a', evidence)]} /></ToolsExpandedContext.Provider>)
    const field = tree.container.querySelector('.auto-mode-review-field')!
    expect(field.getAttribute('data-outcome')).toBe(outcome)
    expect(field.querySelector('.auto-mode-review-label')?.textContent).toBe(label)
    if (scriptStopped) {
      expect(field.textContent).toBe(label)
      expect(tree.container.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe(label)
    }
    expect(field.querySelectorAll('svg path')).toHaveLength(1)
    expect(field.nextElementSibling?.textContent).toContain('Raw output stays intact')
  })
}

for (const family of ['grep', 'edit'] as const) {
  test(`grouped ${family} rows retain member reviews and block precedence`, async () => {
    const member = (id: string, evidence?: AutoModeReview) => ({
      ...tool(id, evidence), toolName: family === 'grep' ? 'Grep' : 'Edit', toolFamily: family,
      input: family === 'grep' ? { pattern: id, path: '/repo' } : { file_path: '/repo/a.ts', old_string: id, new_string: `${id}-new` },
    })
    const blockReason = 'This operation exceeds the approved scope.'
    const rows = [member('a', review), member('b', { ...review, toolUseId: 'b', attemptId: 'b', outcome: 'blocked', completedAt: 10000, reason: blockReason })]
    const tree = await harness.mount(<ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}><TranscriptRowsView rows={rows} /></ToolsExpandedContext.Provider>)
    expect(tree.container.querySelectorAll('.auto-mode-review')).toHaveLength(3)
    expect(tree.container.textContent).toContain(blockReason)
    expect(tree.container.textContent).not.toContain(reason)
    expect(tree.container.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Blocked after 9s')
  })
}

test('subagent internal calls keep their own review rather than attributing it to the parent agent', async () => {
  const child = { ...tool('a', review), parentToolUseId: 'agent' }
  const agent = { ...tool('agent'), toolName: 'Agent', toolFamily: 'agent' as const, input: { description: 'Check the branch', prompt: 'Check it' }, children: [child] }
  const tree = await harness.mount(<ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}><TranscriptRowsView rows={[agent]} /></ToolsExpandedContext.Provider>)
  expect(tree.container.querySelector('[data-agent-tool-id] > button .auto-mode-review')).toBeNull()
  await click(tree.container.querySelector('[data-agent-tool-id] > button'))
  expect(tree.container.textContent).not.toContain(reason)
  expect(tree.container.querySelectorAll('.auto-mode-review')).toHaveLength(1)
})

test('successful generated images keep their existing image-only presentation', async () => {
  const image = { ...tool('a', review), toolName: 'GenerateImage', toolFamily: 'imagegen' as const,
    result: { content: 'Image created.', isError: false, diff: null, generatedImage: {
      filePath: '/sample-image.png', model: 'offline', size: '1024x1024', outputFormat: 'png' as const, bytes: 1,
      preview: { mediaType: 'image/png' as const, data: 'AA==' },
    } },
  }
  const tree = await harness.mount(<TranscriptRowsView rows={[image]} />)
  expect(tree.container.querySelector('img[alt=\"Generated image\"]')).not.toBeNull()
  expect(tree.container.querySelector('.auto-mode-review')).toBeNull()
  expect(tree.container.querySelector('.auto-mode-review-field')).toBeNull()
})

test('parallel agent cards keep their review marks without a reason-only expand action', async () => {
  const agent = (id: string, index: number, evidence?: AutoModeReview) => ({
    ...tool(id, evidence), toolName: 'Agent', toolFamily: 'agent' as const, messageId: 'parallel-agents', blockIndex: index,
    input: { description: `Check ${id}`, prompt: `Check ${id}` },
  })
  const tree = await harness.mount(<TranscriptRowsView rows={[agent('a', 0, review), agent('b', 1)]} />)
  expect(tree.container.querySelectorAll('.auto-mode-review')).toHaveLength(2)
  const card = tree.container.querySelector('[data-agent-tool-id="a"]')!
  expect(card.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Command reviewed for 12s')
  expect(card.querySelector('button[aria-expanded]')).toBeNull()
})
