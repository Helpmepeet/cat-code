import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, memo, Profiler } from 'react'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { TranscriptRowsView } from './TranscriptView.js'
import { ToolInspector } from './ToolInspector.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import { ToolOutputContext } from './toolOutputPanel.js'
import type { NestedToolUseRow } from './transcriptProjector.js'
import type { CodeModeEnvelope } from './codeMode.js'
import { PermissionQueue } from './PermissionQueue.js'
import { CodeModeCard } from './CodeModeCard.js'
import { codeModeBackgroundFixture } from './codeModeBackgroundFixture.js'
import { codeModeLiveView } from './codeModeLiveView.js'
import { TranscriptModeContext } from './transcriptMode.js'
import { createToolCardExpansionStore } from './toolCardExpansion.js'
import { findToolOutputRow } from './toolOutputRow.js'
import { SubagentWorkspace } from './SubagentWorkspace.js'
import { ToolCardStyleContext } from './toolCardStyle.js'
import { FilePaneContext } from './filePaneContext.js'
import { AUTO_MODE_REJECTION_PREFIX, type AutoModeReview } from '../../../src/app-runtime/autoModeReviewContract.js'
let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterEach(async () => { await act(async () => { await harness.nextFrame() }); await harness.unmountAll() })
afterAll(async () => { await harness.teardown() })
function row(id = 'cell', patch: Partial<CodeModeEnvelope> = {}): NestedToolUseRow {
  const cell: CodeModeEnvelope = { kind: 'code-mode', cellId: id, generation: 'g', description: 'Inspect project', code: '// Read files\nRead();\n// Verify\nBash();', status: 'completed', output: 'result text', calls: [{ toolUseId: 'r', name: 'Read', input: { file_path: '/a' }, status: 'completed', line: 2 }, { toolUseId: 'b', name: 'Bash', input: {}, status: 'failed', error: '15 tests failed', line: 4 }], changedFiles: [{ path: '/a', additions: 3 }], ...patch }
  return { kind: 'tool-use', id, sessionId: 's', frameId: id, messageId: id, blockIndex: 0, parentToolUseId: null, toolUseId: id, toolName: 'REPL', toolFamily: 'other', input: { code: cell.code, description: cell.description }, status: 'success', result: { content: 'not the audit output', isError: false, diff: null, codeMode: cell }, agentCompletion: null, children: [] }
}
const transcript = (rows: NestedToolUseRow[]) => <ToolsExpandedContext.Provider value={{ expanded: true, setExpanded: () => {} }}><TranscriptRowsView rows={rows} cwd="/repo" /></ToolsExpandedContext.Provider>
async function click(element: Element) { await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })) }) }
test('the Script transcript card follows the Lines and Cards preference', async () => {
  const value = row('card-style')
  const view = (style: 'lines' | 'cards') => <ToolCardStyleContext.Provider value={{ style, setStyle: () => {} }}>
    {transcript([value])}
  </ToolCardStyleContext.Provider>
  const tree = await harness.mount(view('lines'))
  expect(tree.container.querySelector('.code-mode')?.getAttribute('data-card-style')).toBe('lines')
  await tree.render(view('cards'))
  expect(tree.container.querySelector('.code-mode')?.getAttribute('data-card-style')).toBe('cards')
})
test('Script cards expose child calls without Script source or selected output controls', async () => {
  const value = row('shape-b', { code: 'await Read();\nawait Bash();', calls: [
    { toolUseId: 'r', name: 'Read', input: { file_path: '/a' }, status: 'completed', line: 1 },
    { toolUseId: 'b', name: 'Bash', input: { command: 'echo ok' }, status: 'completed', line: 2 },
  ], changedFiles: [], output: 'selected output' })
  const tree = await harness.mount(transcript([value]))
  expect(tree.container.textContent).not.toContain('await Read()')
  expect(tree.container.textContent).not.toContain('selected output')
  expect(tree.container.textContent).toContain('/a')
  expect(tree.container.textContent).toContain('echo ok')
  const controls = [...tree.container.querySelectorAll('.code-mode button')]
  expect(controls.map(button => button.getAttribute('aria-label') ?? button.textContent).join('\n'))
    .not.toMatch(/\b(Source|Output|Details)\b/i)
})

test('same-line reads form an expandable group without absorbing the next line', async () => {
  const value = row('line-group', { code: 'readMany();\nreadOne();', calls: [
    { toolUseId: 'r1', name: 'Read', input: { file_path: '/first' }, status: 'completed', line: 1 },
    { toolUseId: 'r2', name: 'Read', input: { file_path: '/second' }, status: 'completed', line: 1 },
    { toolUseId: 'r3', name: 'Read', input: { file_path: '/third' }, status: 'completed', line: 2 },
  ], changedFiles: [] })
  const tree = await harness.mount(transcript([value]))
  const group = tree.container.querySelector<HTMLButtonElement>('.code-mode-group-header button')!
  expect(group.textContent).toContain('2 files')
  expect(group.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.textContent).toContain('/third')
  expect(tree.container.textContent).not.toContain('/first')
  await click(group)
  expect(tree.container.querySelector('.code-mode-group-body [data-file-actions]')?.getAttribute('title')).toBe('/first')
  expect(tree.container.querySelector('.code-mode-group-body')?.textContent).toContain('first')
  expect(tree.container.querySelector('.code-mode-group-body')?.textContent).toContain('second')
  await click(group)
  expect(tree.container.textContent).not.toContain('/first')
})

test('adjacent edits group by file, sum real diff counts, and keep unlisted file changes', async () => {
  const path = '/repo/long/folder/target.ts'
  const value = row('edit-run', { code: 'edit();\nedit();\nedit();', calls: [1, 2, 3].map((line) => ({
    toolUseId: `edit-${line}`, name: 'Edit', status: 'completed', line, input: { file_path: path, old_string: 'old source' },
  })), changedFiles: [{ path, additions: 3, deletions: 1 }, { path: '/repo/extra.ts' }] })
  value.children = [1, 2, 3].map(line => ({
    ...row(`edit-${line}`), parentToolUseId: value.toolUseId, toolName: 'Edit', toolFamily: 'edit',
    input: { file_path: path },
    result: { content: 'Edited', isError: false, diff: line === 3 ? null : {
      filePath: path, hunks: [{ oldStart: line * 6, oldLines: 2, newStart: line * 6, newLines: 3,
        lines: line === 1 ? [' keep', '-old first', '+first', '+another'] : [' keep', '+second'] }],
    } },
  }))
  const opened: string[] = []
  const tree = await harness.mount(<FilePaneContext.Provider value={async (_id, path) => {
    opened.push(path)
    return { ok: true }
  }}>{transcript([value])}</FilePaneContext.Provider>)
  const group = tree.container.querySelector('.code-mode-group-header')!
  expect(group.textContent).toContain('long/folder/target.ts')
  expect(group.textContent).not.toContain('/repo/')
  expect(group.textContent).toContain('3 edits')
  expect(group.textContent).toContain('+3−1')
  expect(tree.container.querySelector('.code-mode-changes summary')?.textContent).toBe('1 file changed')
  await click(group.querySelector('button')!)
  const edits = [...tree.container.querySelectorAll('.code-mode-group-body .code-mode-member')]
  expect(edits.map(edit => edit.querySelector('.code-mode-member-target')?.textContent)).toEqual(['line 7', 'line 13', 'old source'])
  await click(tree.container.querySelector('.code-mode-open-file')!)
  expect(opened).toEqual([path])
  const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  await act(async () => { group.querySelector('[data-file-actions]')!.dispatchEvent(contextMenu) })
  expect(contextMenu.defaultPrevented).toBe(true)
  expect(document.querySelector('[role="menu"]')?.textContent).toContain('Copy')
  await click(edits[0]!)
  expect(tree.container.querySelector('.code-mode-member-body')?.textContent).toContain('old first')
  expect(tree.container.querySelector('.code-mode-member-body')?.textContent).toContain('another')
})

test('same-line MCP rows show a readable tool name and identify the calls inside', async () => {
  const value = row('mcp-run', { calls: ['one', 'two'].map(query => ({
    toolUseId: query, name: 'mcp__tracker__find_issue', input: { query }, status: 'completed', line: 1,
  })), changedFiles: [] })
  const tree = await harness.mount(transcript([value]))
  const group = tree.container.querySelector('.code-mode-group-header button')!
  expect(group.textContent).toContain('tracker · find issue')
  expect(group.textContent).toContain('2 calls')
  await click(group)
  expect([...tree.container.querySelectorAll('.code-mode-group-body .code-mode-member-target')].map(el => el.textContent)).toEqual(['one', 'two'])
})

test('a Script with one Bash call shows the Bash result even when the Script emits a summary', async () => {
  const calls: CodeModeEnvelope['calls'] = [{
    toolUseId: 'bash', name: 'Bash', status: 'completed', line: 1,
    input: { command: 'printf finished' }, result: { content: 'finished', isError: false },
  }]
  const first = row('one-bash-echo', { calls, output: 'finished', changedFiles: [] })
  const second = row('one-bash-transform', { calls, output: 'completion confirmed', changedFiles: [] })
  const tree = await harness.mount(transcript([first, second]))
  const results = [...tree.container.querySelectorAll('.code-mode-member-body')]
  expect(results).toHaveLength(2)
  for (const result of results) expect(result.textContent).toContain('finished')
})

test('a saved Bash result shows its file without a failure indicator after restore', async () => {
  const savedOutput = { path: '/output/session/tool-results/stdout.txt', bytes: 99_552 }
  const value = row('saved-output', { calls: [{
    toolUseId: 'saved-bash', name: 'Bash', input: { command: 'cat report.txt' },
    status: 'completed', savedOutput, result: { omitted: true },
  }], changedFiles: [] })
  const tree = await harness.mount(transcript([value]))
  expect(tree.container.textContent).toContain('Output saved to file')
  expect(tree.container.textContent).toContain(savedOutput.path)
  expect(tree.container.querySelector('[aria-label="Failed"], .code-mode-error')).toBeNull()
})

test('a repeated result prefix opens its matching child call in a group', async () => {
  const content = '14\tconst a = 1\n15\tconst b = 2'
  const calls: CodeModeEnvelope['calls'] = [
    { toolUseId: 'read-a', name: 'Read', status: 'completed', line: 1, input: { file_path: '/repo/a' }, result: { content, isError: false } },
    { toolUseId: 'read-b', name: 'Read', status: 'completed', line: 1, input: { file_path: '/repo/b' } },
  ]
  const echo = row('read-echo', { calls, output: '14\tconst a', changedFiles: [] })
  const distinct = row('read-distinct', { calls: calls.map(call => ({ ...call })), output: '14\tconst a\nSummary: one match', changedFiles: [] })
  const tree = await harness.mount(transcript([echo, distinct]))
  const [echoCard, distinctCard] = [...tree.container.querySelectorAll('.code-mode')]
  expect(echoCard!.querySelector('.code-mode-group-body .code-mode-member-body')?.textContent).toContain('const a = 1')
  expect(distinctCard!.querySelector('.code-mode-group-header button')?.getAttribute('aria-expanded')).toBe('false')
})

test('a Script failure appears on its failed call only when that call carries the same reason', async () => {
  const value = (id: string, error?: string) => row(id, {
    status: 'failed', calls: [{ toolUseId: id + '-bash', name: 'Bash', input: { command: 'check' }, status: 'failed', error }],
    error: 'Host request failed', output: `[Code Mode] failed; cell ${id}; generation g.\n0 child calls completed; 1 failed, blocked, or cancelled.\nHost request failed\nNon-successful calls: Bash (failed). Earlier effects were not rolled back.`,
    changedFiles: [],
  })
  const tree = await harness.mount(transcript([value('same-error', 'Host request failed'), value('missing-error')]))
  const [same, missing] = [...tree.container.querySelectorAll('.code-mode')]
  expect(same!.querySelector('.code-mode-single button')?.getAttribute('aria-expanded')).toBe('false')
  await click(same!.querySelector('.code-mode-single button')!)
  expect(same!.textContent?.match(/Host request failed/g)).toHaveLength(1)
  expect(same!.querySelector('.code-mode-member-body')?.textContent).toContain('Host request failed')
  expect(missing!.querySelector('.code-mode-body > .code-mode-error')?.textContent).toBe('Host request failed')
})

function scriptDenial() {
  const reason = 'The user did not authorize this action.'
  const fence = 'This Script did not receive a covering approval. Author a new Script after resolving the refusal.'
  const raw = AUTO_MODE_REJECTION_PREFIX + reason
  const review: AutoModeReview = {
    type: 'tool.review', toolUseId: 'denied', attemptId: 'attempt', startedAt: 1000,
    completedAt: 3000, outcome: 'blocked', reason,
  }
  const code = '// First command\nawait Bash();\n// Queued command\nawait Bash();\n// Unsubmitted command\nawait Bash();'
  const denied = { toolUseId: 'denied', name: 'Bash', status: 'failed', line: 2, input: { command: 'echo first' },
    error: `Denied by Auto Mode. ${reason}`, result: { content: raw, isError: true, permission: 'denied' } }
  const held = { toolUseId: 'held', name: 'Bash', status: 'blocked', line: 4, input: { command: 'echo queued' }, error: fence }
  const output = 'A separate output note from the Script.'
  const parent = row('script-denial', {
    status: 'blocked', code, error: fence, output, calls: [denied, held], changedFiles: [],
  })
  const child: NestedToolUseRow = {
    ...row('denied'), parentToolUseId: parent.toolUseId, toolName: 'Bash', toolFamily: 'bash',
    input: denied.input, status: 'error', result: { content: raw, isError: true, diff: null },
    codeMode: { cellId: parent.toolUseId, generation: 'g', line: 2 }, autoModeReview: review,
  }
  return { parent: { ...parent, children: [child] }, child, denied, reason, fence, raw }
}

test('whole-Script reviewing, asking, and blocking stay on the Script header', async () => {
  const fixture = scriptDenial()
  const child = { ...fixture.child, autoModeReview: { ...fixture.child.autoModeReview!, scope: 'script' as const, completedAt: 2400 } }
  const { reason, fence } = fixture
  const parent = { ...fixture.parent, children: [child] }
  const reviewing = { ...parent, status: 'pending' as const, result: null, children: [{
    ...child, status: 'pending' as const, result: null,
    autoModeReview: { ...child.autoModeReview!, outcome: 'reviewing' as const, reason: undefined, completedAt: undefined },
  }] }
  const view = (value: NestedToolUseRow) => <ToolsExpandedContext.Provider value={{ expanded: false, setExpanded() {} }}>
    <TranscriptRowsView rows={[value]} />
  </ToolsExpandedContext.Provider>
  const tree = await harness.mount(view(reviewing))
  expect(tree.container.querySelectorAll('.code-mode-linked-call')).toHaveLength(1)
  const headerShield = () => tree.container.querySelector<HTMLElement>('.code-mode-header .auto-mode-review')!
  expect(headerShield().getAttribute('aria-label')).toBe('Reviewing script')
  expect(tree.container.querySelector('.code-mode-linked-call .auto-mode-review')).toBeNull()
  expect(tree.container.querySelector('.auto-mode-review-field')).toBeNull()
  await tree.render(view({ ...reviewing, children: [{ ...reviewing.children[0]!,
    autoModeReview: { ...child.autoModeReview, outcome: 'asking' },
  }] }))
  expect(headerShield().getAttribute('aria-label')).toBe('Auto Mode requested Script approval')
  expect(tree.container.querySelector('.code-mode-linked-call .auto-mode-review')).toBeNull()
  await tree.render(view({ ...reviewing, children: [child] }))
  expect(tree.container.querySelectorAll('.code-mode-linked-call')).toHaveLength(1)
  expect(tree.container.querySelector('.code-mode-body')?.firstElementChild?.textContent).toBe(`Script blocked by Auto Mode${reason}`)
  await tree.render(view(parent))

  const [held, queued] = [...tree.container.querySelectorAll('.code-mode-linked-call')]
  expect(tree.container.querySelectorAll('.code-mode-linked-call')).toHaveLength(2)
  expect(held!.querySelector('.code-mode-not-run-note')?.textContent).toBe('Held')
  expect(held!.querySelector('.auto-mode-review, .auto-mode-review-field, .code-mode-dot')).toBeNull()
  await click(held!.querySelector('button.code-mode-member')!)
  expect(held!.querySelector('.code-mode-not-run-explanation')?.textContent).toContain('This call did not run.')
  const shield = headerShield()
  expect(shield.getAttribute('aria-label')).toBe('Script blocked after 1.4s')
  await act(async () => { shield.focus() })
  expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Script blocked after 1.4s')
  await act(async () => { shield.blur() })

  expect(queued!.querySelector('.code-mode-not-run-note')?.textContent).toBe('Not run')
  expect(queued!.querySelector('.code-mode-dot, .auto-mode-review')).toBeNull()
  expect(queued!.querySelector('.code-mode-member-body')).toBeNull()
  await click(queued!.querySelector('button.code-mode-member')!)
  expect(queued!.querySelector('.code-mode-not-run-explanation')?.textContent).toBe('The script stopped before this command could run.')
  expect(tree.container.textContent).not.toContain(fence)

})

test.each(['full', 'focused'] as const)('%s shows a one-action shield and a later whole-Script shield in the same Script', async mode => {
  const calls = ['fallback', 'trigger', 'covered'].map((toolUseId, index) => ({
    name: 'Bash', toolUseId, input: { command: `echo ${toolUseId}` }, status: 'completed', line: index + 1,
  }))
  const script = row('mixed-review', {
    code: calls.map(call => call.input.command).join('\n'), status: 'completed', changedFiles: [], calls,
  })
  script.children = calls.map((call, index) => ({
    ...neighboringBash(call.toolUseId, 'success'),
    input: call.input, parentToolUseId: script.toolUseId,
    codeMode: { cellId: script.toolUseId, generation: 'g', line: index + 1 },
    autoModeReview: index === 2 ? undefined : {
      type: 'tool.review', toolUseId: call.toolUseId, attemptId: `review-${index}`,
      startedAt: 1000, completedAt: 2800, outcome: 'allowed', scope: index === 0 ? 'one_action' : 'script',
    },
  }))
  const tree = await harness.mount(mode === 'focused' ? focusedScriptDenialView([script]) : transcript([script]))
  const header = tree.container.querySelector(mode === 'focused' ? '.focused-step-head' : '.code-mode-disclosure')!
  expect(header.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Script reviewed for 1.8s')
  if (header.getAttribute('aria-expanded') === 'false') await click(header)
  const members = [...tree.container.querySelectorAll('.code-mode-linked-call')]
  expect(members).toHaveLength(3)
  expect(members[0]!.querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Command approved once')
  expect(members[1]!.querySelector('.auto-mode-review')).toBeNull()
  expect(members[2]!.querySelector('.auto-mode-review')).toBeNull()
  expect(tree.container.querySelectorAll('.auto-mode-review')).toHaveLength(2)
})

test('restored Script denials keep distinct guidance and substantive output', async () => {
  const { parent, child, denied, reason, raw } = scriptDenial()
  const cell = parent.result!.codeMode!
  const guidance = 'Ask the user before retrying this action.'
  const content = `${raw}\n${guidance}`
  const detail = `Denied by Auto Mode. ${reason}\nA different recovery note.`
  const actual = { ...child, result: { ...child.result!, content } }
  const value = { ...parent, children: [actual], result: { ...parent.result!, codeMode: {
    ...cell, calls: [{ ...denied, error: detail, result: { ...denied.result, content } }, cell.calls[1]!],
  } } }
  const tree = await harness.mount(transcript([value]))
  const body = tree.container.querySelectorAll('.code-mode-member-body')
  expect(body).toHaveLength(1)
  expect(body[0]!.querySelector('.auto-mode-review-field')?.textContent).toBe(`Blocked by Auto mode${reason}`)
  expect(body[0]!.querySelector('.code-mode-error')?.textContent).toBe(detail)
  expect(body[0]!.querySelector('.inline-tool-output')?.textContent).toContain(guidance)

  // After a bounded restore, the retained error is still visible without a fabricated review.
  await tree.unmount()
  const auditOnly = await harness.mount(transcript([{ ...value, children: [] }]))
  expect(auditOnly.container.querySelector('.code-mode-linked-call .code-mode-status')?.textContent).toBe('Blocked')
  expect(auditOnly.container.querySelector('.auto-mode-review-field')).toBeNull()
  expect(auditOnly.container.querySelectorAll('.code-mode-not-run-note')).toHaveLength(1)
  expect(auditOnly.container.querySelector('.code-mode-member-body')?.textContent).toContain(guidance)
})

test('a restored Script shows the ledger result until the matching child result arrives', async () => {
  const { parent, child, denied, raw } = scriptDenial()
  const cell = parent.result!.codeMode!
  const content = raw + '\nAdvice retained in the ledger.'
  const saved = { ...parent, result: { ...parent.result!, codeMode: {
    ...cell, calls: [{ ...denied, result: { ...denied.result, content } }, cell.calls[1]!],
  } } }
  const view = (restored: NestedToolUseRow) => transcript([{ ...saved, children: [restored] }])
  const tree = await harness.mount(view({ ...child, result: null, status: 'pending' }))
  const denial = () => tree.container.querySelector('.code-mode-linked-call .code-mode-member-body')!
  expect(denial().querySelector('.auto-mode-review-field')).not.toBeNull()
  expect(denial().querySelector('.inline-tool-output')?.textContent).toContain('Advice retained in the ledger.')
  await tree.render(view({ ...child, result: { ...child.result!, content: 'Actual child output.' } }))
  expect(denial().querySelector('.inline-tool-output')?.textContent).toContain('Actual child output.')
  expect(denial().textContent).not.toContain('Advice retained in the ledger.')
})

function focusedScriptDenialView(calls: NestedToolUseRow[]) {
  const user = { id: 'denial-user', sessionId: calls[0]!.sessionId, frameId: 'denial-user', messageId: 'denial-user', blockIndex: 0, parentToolUseId: null, children: [],
    kind: 'user-text' as const, role: 'user' as const, content: 'Check the files', isReplay: false }
  return <TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}>
    <TranscriptRowsView rows={[user, ...calls]} turnLive />
  </TranscriptModeContext.Provider>
}

function neighboringBash(id: string, status: 'pending' | 'success'): NestedToolUseRow {
  return { ...row(id), toolName: 'Bash', toolFamily: 'bash', status, input: { command: 'pwd' },
    result: status === 'success' ? { content: '/repo', isError: false, diff: null } : null }
}

test.each([false, true])('Focused announces a child denial before the Script receipt (prior work: %s)', async prior => {
  const fixture = scriptDenial()
  const child = { ...fixture.child, autoModeReview: { ...fixture.child.autoModeReview!, scope: 'script' as const } }
  const parent = { ...fixture.parent, children: [child] }
  const pending = { ...parent, status: 'pending' as const, result: null }
  const reviewing = { ...child, status: 'pending' as const, result: null,
    autoModeReview: { ...child.autoModeReview!, outcome: 'reviewing' as const, reason: undefined, completedAt: undefined } }
  const view = (script: NestedToolUseRow) => focusedScriptDenialView(prior ? [neighboringBash('prior', 'success'), script] : [script])
  const tree = await harness.mount(view({ ...pending, children: [reviewing] }))
  const head = () => tree.container.querySelector('.focused-step-head')!
  if (!prior) expect(head().querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Reviewing script')
  expect(head().querySelector('.focused-fail-note')).toBeNull()
  await tree.render(view({ ...pending, children: [{ ...child, status: 'pending', result: null }] }))
  expect(head().hasAttribute('data-running')).toBe(false)
  expect(head().querySelector('.focused-step-text > :not([aria-hidden])')?.textContent).toBe(prior ? 'Ran 1 command' : 'Blocked Inspect project')
  expect(head().querySelector('.focused-fail-note')).toBeNull()
  expect(head().querySelector('.code-mode-not-run-note')).toBeNull()
  expect(tree.container.querySelector('.focused-step-body .code-mode-body')?.firstElementChild?.textContent)
    .toBe(`Script blocked by Auto Mode${fixture.reason}`)
  if (!prior) expect(head().querySelector('.auto-mode-review')?.getAttribute('aria-label')).toBe('Script blocked after 2s')
  await tree.render(view(parent))
  expect(head().querySelector('.focused-fail-note')).toBeNull()
  expect(head().querySelector('.code-mode-not-run-note')?.textContent).toBe('1 not run')
})

test('collapsing a live Focused step keeps a denied Script out of the error count', async () => {
  const { parent } = scriptDenial()
  const tree = await harness.mount(focusedScriptDenialView([{ ...parent, status: 'error' }, neighboringBash('next', 'pending')]))
  const head = tree.container.querySelector('.focused-step-head')!
  expect(head.getAttribute('aria-expanded')).toBe('true')
  await click(head)
  const rolling = tree.container.querySelector('.focused-call-row:has(.code-mode-identity)')!
  expect(rolling.textContent).toContain('Inspect project')
  expect(rolling.textContent).toContain('Blocked')
  expect(rolling.textContent).toContain('1 not run')
  expect(rolling.textContent).not.toMatch(/\berrors?\b|0 calls/)
})

test('Focused shows the Script title and separate denial notes, with no failed count', async () => {
  const { parent, reason } = scriptDenial()
  const user = { id: 'script-user', sessionId: parent.sessionId, frameId: 'script-user', messageId: 'script-user',
    blockIndex: 0, parentToolUseId: null, children: [], kind: 'user-text' as const, role: 'user' as const,
    content: 'Check the files', isReplay: true }
  const tree = await harness.mount(<TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}>
    <TranscriptRowsView rows={[user, parent]} />
  </TranscriptModeContext.Provider>)
  const turn = tree.container.querySelector('.focused-fold-head')!
  if (turn.getAttribute('aria-expanded') === 'false') await click(turn)
  const head = tree.container.querySelector('.focused-step-head')!
  expect(head.querySelector('.focused-step-text')?.textContent).toBe('Blocked Inspect project')
  expect(head.textContent).not.toContain('1 blocked')
  expect(head.textContent).toContain('1 not run')
  expect(head.textContent).not.toMatch(/\b(?:failed|error)\b/)
  expect(head.getAttribute('aria-expanded')).toBe('true')
  const body = tree.container.querySelector('.focused-step-body')!
  expect(body.querySelector('.code-mode-header')).toBeNull()
  expect(body.querySelector('.auto-mode-review-field')?.textContent).toContain(reason)
  expect(body.querySelector('.code-mode-not-run-explanation')).toBeNull()
})

test('live grouped calls show progress and reveal their children when expanded', async () => {
  const value = row('group-progress', { code: 'readMany();', status: 'running', calls: [
    { toolUseId: 'p1', name: 'Read', input: { file_path: '/first' }, status: 'completed', line: 1 },
    { toolUseId: 'p2', name: 'Read', input: { file_path: '/second' }, status: 'running', line: 1 },
  ], changedFiles: [] })
  const tree = await harness.mount(transcript([value]))
  const group = tree.container.querySelector<HTMLButtonElement>('.code-mode-group-header button')!
  expect(group.textContent).toContain('1 of 2')
  expect(group.parentElement?.querySelector('[aria-label="Running"]')).not.toBeNull()
  expect(group.textContent).not.toContain('Running')
  await click(group)
  const children = tree.container.querySelector('.code-mode-group-body')!
  expect(children.textContent).toContain('first')
  expect(children.textContent).toContain('second')
})

test('real transcript renders Script calls, caught errors and partial files', async () => {
  const tree = await harness.mount(transcript([row('caught')]))
  expect(tree.container.textContent).toContain('SCRIPT')
  expect(tree.container.textContent).toContain('/a')
  expect(tree.container.textContent).toContain('1 call failed')
  expect(tree.container.querySelector('.code-mode-header [aria-label="Completed"]')).toBeNull()
  expect(tree.container.textContent).not.toContain('15 tests failed')
  await click(tree.container.querySelector('.code-mode-single:has(.code-mode-status) button')!)
  expect(tree.container.textContent).toContain('15 tests failed')
  expect(tree.container.querySelector('.code-mode-file')?.textContent).toContain('/a +3')
})
test('a running Script settles closed unless the user opened one of its results', async () => {
  const call = { toolUseId: 'check', name: 'Bash', input: { command: 'bun run typecheck' }, status: 'failed',
    error: 'Exit code 1\nType checking reported a mismatch', result: { isError: true, content: 'Exit code 1\nType checking reported a mismatch' } }
  const value = (status: 'running' | 'completed') => {
    const script = row('inspect-result', { status, calls: [call], changedFiles: [] })
    return { ...script, status: status === 'running' ? 'pending' as const : script.status }
  }
  const view = (status: 'running' | 'completed') => <TranscriptRowsView rows={[value(status)]} turnLive={status === 'running'} />
  for (const inspect of [false, true]) {
    const tree = await harness.mount(view('running'))
    const header = () => tree.container.querySelector('.code-mode-disclosure')!
    expect(header().getAttribute('aria-expanded')).toBe('true')
    expect(tree.container.textContent).not.toContain('Type checking reported a mismatch')
    if (inspect) await click(tree.container.querySelector('.code-mode-single button')!)
    await tree.render(view('completed'))
    expect(header().getAttribute('aria-expanded')).toBe(String(inspect))
    expect(header().textContent).toContain('1 call failed')
    expect(tree.container.textContent?.includes('Type checking reported a mismatch')).toBe(inspect)
    await tree.unmount()
  }
})

test('Script groups count successful edits, failed attempts and only commands that ran', async () => {
  const script = row('mixed-groups', { code: 'edits();\nchecks();', changedFiles: [{ path: '/repo/file.ts' }], calls: [
    { toolUseId: 'e1', name: 'Edit', input: { file_path: '/repo/file.ts' }, line: 1, status: 'completed' },
    { toolUseId: 'e2', name: 'Edit', input: { file_path: '/repo/file.ts' }, line: 1, status: 'failed', error: 'Could not find old text' },
    { toolUseId: 'e3', name: 'Edit', input: { file_path: '/repo/file.ts' }, line: 1, status: 'failed', error: 'Ambiguous replacement' },
    { toolUseId: 'b1', name: 'Bash', input: { command: 'bun run typecheck' }, line: 2, status: 'failed', started: true, error: 'Exit code 1' },
    { toolUseId: 'b2', name: 'Bash', input: {}, line: 2, status: 'failed', started: false, error: 'Missing command' },
    { toolUseId: 'b3', name: 'Bash', input: { command: 'bun test ./renderer.test.ts' }, line: 2, status: 'completed' },
  ] })
  const tree = await harness.mount(<TranscriptRowsView rows={[script]} />)
  const header = tree.container.querySelector('.code-mode-disclosure')!
  expect(header.textContent).toContain('4 calls failed')
  expect(header.getAttribute('aria-expanded')).toBe('false')
  await click(header)
  const [edits, commands] = [...tree.container.querySelectorAll('.code-mode-group-header button')]
  expect(edits!.textContent).toContain('1 edit')
  expect(edits!.textContent).toContain('2 failed attempts')
  expect(edits!.textContent).not.toContain('3 edits')
  expect(edits!.getAttribute('aria-expanded')).toBe('false')
  expect(commands!.textContent).toContain('2 commands ran')
  expect(commands!.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.textContent).not.toContain('Missing command')
  await click(commands!)
  expect(tree.container.textContent).not.toContain('Missing command')
  const unexecuted = tree.container.querySelectorAll('.code-mode-group-body .code-mode-single button')[1]!
  await click(unexecuted)
  expect(tree.container.textContent).toContain('Missing command')
})

test('a Script failure attributed to a line displays its location', async () => {
  const value = row('failed-line', { status: 'failed', code: 'const r = Read();\nr.content.map(x => x);', calls: [], changedFiles: [], error: 'not a function', line: 2 })
  const tree = await harness.mount(transcript([value]))
  expect(tree.container.querySelector('.code-mode-body > .code-mode-error')?.textContent).toBe('Line 2: not a function')
})

test('large Script call sets mount a bounded number of child rows', async () => {
  const value = row('large', { output: 'line\n'.repeat(100000), code: 'Read();\n'.repeat(10000), calls: Array.from({ length: 10000 }, (_, index) => ({ toolUseId: String(index), name: 'Read', input: {}, status: 'completed', line: index + 1 })) })
  const tree = await harness.mount(transcript([value]))
  const mountedSteps = tree.container.querySelectorAll('.code-mode-step').length
  expect(mountedSteps).toBeGreaterThan(0)
  expect(mountedSteps).toBeLessThan(200)
})

test('running receipt, cancellation and syntax errors remain distinct', async () => {
  const tree = await harness.mount(transcript([row('receipt', { status: 'running', calls: [], changedFiles: [] }), row('cancelled', { status: 'cancelled', error: 'Stopped after edit' }), row('syntax', { status: 'failed', calls: [], error: 'SyntaxError: unexpected token' })]))
  expect(tree.container.querySelector('.code-mode-header .code-mode-dot-running')?.getAttribute('aria-label')).toBe('Running')
  expect(tree.container.querySelector('.code-mode-header .code-mode-status-cancelled')?.textContent).toBe('Stopped')
  expect(tree.container.textContent).toContain('Stopped after edit')
  expect(tree.container.textContent).toContain('SyntaxError: unexpected token')
})
test('a permission request uses engine Script origin even before transcript rows arrive', async () => {
  const script_source = { cellId: 'permission-source', generation: 'g', line: 2 }
  const request = { requestId: 'approval', request: { subtype: 'can_use_tool' as const, tool_name: 'Bash', tool_use_id: 'r', input: { command: 'date' } } }
  const child = { ...request, request: { ...request.request, script_source } }
  const tree = await harness.mount(<PermissionQueue items={[{ request: child, dismissed: false, submitted: false }]} onAllow={() => {}} onDeny={() => {}} onRestore={() => {}} />)
  expect(tree.container.querySelector('input[aria-label="Deny with a reason"]')).not.toBeNull()
  expect(tree.container.querySelector('.code-mode-permission-badge')).toBeNull()
  expect(tree.container.querySelector('[aria-label="Run"]')).not.toBeNull()
  await tree.render(<PermissionQueue items={[{ request: { ...request, request: { ...request.request, tool_use_id: 'unrelated', input: { command: 'date', codeMode: script_source } } }, dismissed: false, submitted: false }]} onAllow={() => {}} onDeny={() => {}} onRestore={() => {}} />)
  expect(tree.container.querySelector('input[aria-label="Deny with a reason"]')).toBeNull()
})

test('streaming input, live children and waiting permissions retain the Script object', async () => {
  const value = { ...row('streaming'), input: {}, status: 'pending' as const, result: null }
  const tree = await harness.mount(transcript([value]))
  const element = tree.container.querySelector('.code-mode')
  expect(element).not.toBeNull()
  const streaming = { ...value, input: { description: 'Read files', code: '// Read files\nRead(' } }
  await tree.render(transcript([streaming]))
  expect(tree.container.querySelector('.code-mode')).toBe(element)
  expect(tree.container.textContent).not.toContain('Waiting for output')
  await tree.render(<CodeModeCard row={streaming} waitingForApproval renderChild={() => null} />)
  expect(tree.container.textContent).toContain('Waiting for approval')
})

test('streaming Script input causes zero commits in an unchanged sibling cell', async () => {
  const historical = row('historical')
  const pending = { ...row('stream-source'), result: null, status: 'pending' as const }
  const renderChild = () => null
  let historicalCommits = 0
  // Match TranscriptRowView's row-level memo boundary rather than counting
  // Profiler reconciliation caused by the test root itself.
  const HistoricalCell = memo(function HistoricalCell({ value }: { value: NestedToolUseRow }) {
    return <Profiler id="historical-cell" onRender={() => { historicalCommits++ }}><CodeModeCard row={value} renderChild={renderChild} /></Profiler>
  })
  const view = (code: string) => <>
    <HistoricalCell value={historical} />
    <CodeModeCard row={{ ...pending, input: { description: 'Read files', code } }} renderChild={renderChild} />
  </>
  const tree = await harness.mount(view(''))
  const before = historicalCommits
  for (const code of ['// Read', '// Read files\n', '// Read files\nRead(', '// Read files\nRead();']) await tree.render(view(code))
  await act(async () => { await harness.nextFrame() })
  expect(historicalCommits - before).toBe(0)
})

test('pending scripts open automatically, clean completion closes, and explicit choices win', async () => {
  const pending = { ...row('automatic', { status: 'running' }), status: 'pending' as const }
  const complete = row('automatic', { calls: [] })
  const view = (value: NestedToolUseRow) => <ToolOutputContext.Provider value={() => {}}><TranscriptRowsView rows={[value]} /></ToolOutputContext.Provider>
  const tree = await harness.mount(view(pending))
  const header = () => tree.container.querySelector('.code-mode-disclosure')!
  expect(header().getAttribute('aria-expanded')).toBe('true')
  await tree.render(view(complete))
  expect(header().getAttribute('aria-expanded')).toBe('false')
  await click(header())
  await tree.render(view(pending))
  await tree.render(view(complete))
  expect(header().getAttribute('aria-expanded')).toBe('true')
  await click(header())
  await tree.render(view(pending))
  expect(header().getAttribute('aria-expanded')).toBe('false')
})

test('collapsed partial receipts keep paths visible and large lists bounded for all stopped outcomes', async () => {
  for (const status of ['failed', 'cancelled', 'blocked', 'yielded'] as const) {
    const value = row(`partial-${status}`, { status, changedFiles: Array.from({ length: 10000 }, (_, index) => ({ path: `/changed/file-${index}`, additions: 2 })) })
    const tree = await harness.mount(<TranscriptRowsView rows={[value]} />)
    const header = tree.container.querySelector('.code-mode-disclosure')!
    if (header.getAttribute('aria-expanded') === 'true') await click(header)
    expect(tree.container.querySelector('.code-mode-body')).toBeNull()
    const receipt = tree.container.querySelector('.code-mode-partial')!
    expect(receipt.textContent).toContain('Changed before it stopped')
    expect(receipt.textContent).toContain('/changed/file-0 +2')
    expect(receipt.querySelectorAll('.code-mode-file')).toHaveLength(3)
    expect(receipt.textContent).toContain('Show all 10000 changed files')
    if (status === 'yielded') expect(tree.container.querySelector('.code-mode-status-yielded')?.textContent).toBe('Paused')
    await tree.unmount()
  }
})

test('the stopped receipt follows whether every changed file is visible in the Script', async () => {
  const paths = ['/repo/first.ts', '/repo/second.ts']
  const value = row('write-loop', {
    status: 'failed', code: 'writeAll();',
    changedFiles: paths.map(path => ({ path })),
    calls: paths.map((file_path, index) => ({
      name: 'Write', toolUseId: `write-${index}`, input: { file_path }, status: 'completed', line: 1,
    })),
  })
  const tree = await harness.mount(transcript([value]))
  const receipt = () => tree.container.querySelector('.code-mode-partial')
  const group = () => tree.container.querySelector('.code-mode-group-header button')!
  expect(receipt()?.textContent).toContain('first.ts')
  expect(receipt()?.textContent).toContain('second.ts')
  await click(group())
  expect(tree.container.querySelector('.code-mode-group-body')?.textContent).toContain('second.ts')
  expect(receipt()).toBeNull()
  await click(group())
  expect(receipt()).not.toBeNull()
  await click(tree.container.querySelector('.code-mode-disclosure')!)
  expect(receipt()).not.toBeNull()
  expect(tree.container.querySelector('.code-mode-group-header')).toBeNull()
})

test('a completed Script keeps its file receipt while a Write group hides the names', async () => {
  const paths = ['/repo/a.ts', '/repo/b.ts']
  const value = row('completed-write-loop', {
    code: 'writeAll();', changedFiles: paths.map(path => ({ path })),
    calls: paths.map((file_path, index) => ({
      name: 'Write', toolUseId: `write-${index}`, input: { file_path }, status: 'completed', line: 1,
    })),
  })
  const tree = await harness.mount(transcript([value]))
  const receipt = () => tree.container.querySelector('.code-mode-changes summary')?.textContent
  const group = tree.container.querySelector('.code-mode-group-header button')!
  expect(receipt()).toBe('2 files changed')
  await click(group)
  expect(tree.container.querySelector('.code-mode-group-body')?.textContent).toContain('b.ts')
  expect(receipt()).toBeUndefined()
  await click(group)
  expect(receipt()).toBe('2 files changed')
})

test('Script patch files open independently and send the selected diff to full output', async () => {
  const fileDiffs = [
    { filePath: '/repo/added.ts', operation: 'add' as const, hunks: [] },
    { filePath: '/repo/removed.ts', operation: 'delete' as const,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-old'] }] },
  ]
  const value = row('patch-script', {
    code: 'apply_patch();',
    calls: [{ name: 'apply_patch', toolUseId: 'patch', input: {}, status: 'completed', line: 1 }],
    changedFiles: fileDiffs.map(diff => ({ path: diff.filePath })),
  })
  const patch: NestedToolUseRow = {
    ...row('patch'), parentToolUseId: value.toolUseId, toolName: 'apply_patch', toolFamily: 'edit',
    result: { content: 'Patch applied', isError: false, diff: null, fileDiffs },
  }
  value.children = [patch]
  const opened: (number | undefined)[] = []
  const tree = await harness.mount(<ToolOutputContext.Provider value={(_row, index) => { opened.push(index) }}>
    {transcript([value])}
  </ToolOutputContext.Provider>)
  const [added, removed] = [...tree.container.querySelectorAll('.code-mode-single button[aria-expanded]')]
  expect(added?.textContent).toContain('added.ts')
  expect(removed?.textContent).toContain('removed.ts')
  expect(removed?.textContent).not.toMatch(/\bEdit\b/i)
  await click(added!)
  expect(added?.getAttribute('aria-expanded')).toBe('false')
  expect(removed?.getAttribute('aria-expanded')).toBe('true')
  expect(tree.container.querySelector('.code-mode-member-body')?.textContent).toContain('Deleted')
  const full = [...tree.container.querySelectorAll('button')].find(button => button.textContent === 'Open full output')
  expect(full).toBeDefined()
  await click(full!)
  expect(opened).toEqual([1])
})

test('a one-file Script patch shows the path on its row and keeps the operation in the diff', async () => {
  const filePath = '/repo/solo.ts'
  const fileDiff = { filePath, operation: 'delete' as const, hunks: [] }
  const value = row('single-patch-script', {
    code: 'apply_patch();', changedFiles: [{ path: filePath }],
    calls: [{ name: 'apply_patch', toolUseId: 'single-patch', input: { input: `*** Delete File: ${filePath}` }, status: 'completed', line: 1 }],
  })
  value.children = [{
    ...row('single-patch'), parentToolUseId: value.toolUseId, toolName: 'apply_patch', toolFamily: 'edit',
    result: { content: 'Patch applied', isError: false, diff: null, fileDiffs: [fileDiff] },
  }]
  const tree = await harness.mount(transcript([value]))
  const member = tree.container.querySelector('.code-mode-single')!
  expect(member.querySelector('[title="/repo/solo.ts"]')).not.toBeNull()
  await click(member.querySelector('.code-mode-member')!)
  const body = tree.container.querySelector('.code-mode-member-body')?.textContent
  expect(body).toContain('Deleted')
  expect(body).not.toContain('solo.ts')
})

test('approved launch-only Skills use a static title with or without a Script parent', async () => {
  const approvalReason = 'The user asked to load this skill.'
  const skill: NestedToolUseRow = {
    ...row('skill'), toolName: 'Skill', toolFamily: 'skill', input: { skill: ' /notes ' },
    result: { content: 'Launching skill: notes', isError: false, diff: null },
    autoModeReview: { type: 'tool.review', toolUseId: 'skill', attemptId: 'skill-review', outcome: 'allowed', startedAt: 1000, completedAt: 2000, reason: approvalReason },
  }
  const script = row('load-skill', {
    code: 'Skill();', status: 'yielded', changedFiles: [],
    calls: [{ name: 'Skill', toolUseId: 'skill', input: skill.input, status: 'completed', line: 1 }],
  })
  script.children = [{ ...skill, parentToolUseId: script.toolUseId }]
  const tree = await harness.mount(transcript([skill, script]))
  expect(tree.container.textContent).not.toContain('Launching skill')
  const skillHeaders = [...tree.container.querySelectorAll('button[aria-expanded]')]
    .filter(button => button.textContent?.includes('/notes'))
  expect(skillHeaders).toHaveLength(0)
  expect(tree.container.querySelectorAll('[data-outcome="allowed"][aria-label="Command reviewed for 1s"]')).toHaveLength(2)
  expect(tree.container.textContent).not.toContain(approvalReason)
  expect(tree.container.querySelector('.code-mode-single .code-mode-member-target')?.textContent).toContain('/notes')
})

test('ordinary and MCP audit-shaped results cannot impersonate Script transcript or inspector', async () => {
  for (const toolName of ['Bash', 'mcp__foreign__audit']) {
    const ordinary = { ...row(`lookalike-${toolName}`), toolName }
    const tree = await harness.mount(<>{transcript([ordinary])}<ToolInspector row={ordinary} /></>)
    expect(tree.container.querySelector('.code-mode')).toBeNull()
    expect(tree.container.querySelector('.code-mode-script')).toBeNull()
    await tree.unmount()
  }
})

test('background child frames advance the Script card and Focused counts before the final receipt', async () => {
  const fixture = codeModeBackgroundFixture('background-dom')
  const view = () => <>
    <div data-background-full>{transcript([fixture.row()])}</div>
    <div data-background-focused><TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}>
      <TranscriptRowsView rows={fixture.rows()} turnLive={fixture.row().status === 'pending'} />
    </TranscriptModeContext.Provider></div>
  </>
  const tree = await harness.mount(view())
  const full = () => tree.container.querySelector('[data-background-full]')!
  const focusedCount = () => tree.container.querySelector('[data-background-focused] .focused-fold-detail > span:last-child')?.textContent ?? ''
  expect(full().querySelectorAll('.code-mode-step')).toHaveLength(0)
  fixture.start('live-read', 'Read', 2)
  await tree.render(view())
  expect(full().querySelectorAll('.code-mode-step')).toHaveLength(1)
  expect(full().querySelector('.code-mode-single [aria-label="Running"]')).not.toBeNull()
  expect(focusedCount()).not.toContain('read 1')
  fixture.finish('live-read')
  await tree.render(view())
  expect(full().querySelector('.code-mode-single [aria-label="Running"]')).toBeNull()
  expect(focusedCount()).toContain('read 1')
  expect(fixture.row().result!.codeMode!.calls).toEqual([])
  expect(full().querySelector('.code-mode-member')?.textContent).not.toContain('Invented')
  expect(codeModeLiveView(fixture.row())!.calls.map(call => call.name)).toEqual(['Read'])
  fixture.start('live-check', 'Bash', 4)
  fixture.finish('live-check')
  await tree.render(view())
  expect(full().querySelectorAll('.code-mode-step')).toHaveLength(2)
  expect(full().querySelectorAll('.code-mode-linked-call')).toHaveLength(2)
  expect(focusedCount()).toContain('ran 1')
  const observed = codeModeLiveView(fixture.row())!.calls
  fixture.receipt('running', [{ ...observed[0]!, status: 'running' }])
  await tree.render(view())
  expect(full().querySelectorAll('.code-mode-linked-call')).toHaveLength(2)
  // Final host ledger is authoritative even if older child frames remain.
  fixture.receipt('completed', [observed[0]!])
  await tree.render(view())
  expect(full().querySelectorAll('.code-mode-step')).toHaveLength(1)
  expect(full().querySelectorAll('.code-mode-linked-call')).toHaveLength(1)
  expect(focusedCount()).toContain('read 1')
  expect(focusedCount()).not.toContain('ran 1')
})

test('opened named Focused Scripts are headerless and visible without changing Full expansion choices', async () => {
  for (const status of ['running', 'completed'] as const) {
    const fixture = codeModeBackgroundFixture(`named-${status}`)
    fixture.start('read', 'Read', 2)
    fixture.finish('read')
    fixture.receipt(status, codeModeLiveView(fixture.row())!.calls)
    const store = createToolCardExpansionStore()
    const view = (mode: 'full' | 'focused') => <TranscriptModeContext.Provider value={{ mode, setMode() {} }}><TranscriptRowsView rows={fixture.rows()} turnLive={status === 'running'} toolCardExpansionStore={store} /></TranscriptModeContext.Provider>
    const tree = await harness.mount(view('full'))
    const fullHeader = tree.container.querySelector('.code-mode-disclosure')!
    if (fullHeader.getAttribute('aria-expanded') === 'false') await click(fullHeader)
    await click(tree.container.querySelector('.code-mode-disclosure')!)
    expect(tree.container.querySelector('.code-mode-body')).toBeNull()
    await tree.render(view('focused'))
    const turn = tree.container.querySelector('.focused-fold-head')!
    if (turn.getAttribute('aria-expanded') === 'false') await click(turn)
    const step = tree.container.querySelector('.focused-step-head')!
    expect(step.textContent).toContain('Inspect in background')
    if (step.getAttribute('aria-expanded') === 'false') await click(step)
    const body = tree.container.querySelector('.focused-step-body')!
    expect(Boolean(body.querySelector('.code-mode-header'))).toBe(false)
    expect(body.querySelector('.code-mode-body')).not.toBeNull()
    expect(body.querySelector('.code-mode-member')?.textContent).toContain('/repo/a')
    await tree.render(view('full'))
    expect(tree.container.querySelector('.code-mode-disclosure')?.getAttribute('aria-expanded')).toBe('false')
    expect(tree.container.querySelector('.code-mode-body')).toBeNull()
    await tree.unmount()
  }
})

test('zero-call parse failures keep a visible Focused error', async () => {
  const value = { ...row('named-parse', { status: 'failed', calls: [], code: 'const = ;', error: 'SyntaxError: unexpected token' }), status: 'error' as const }
  const user = { id: 'parse-user', sessionId: value.sessionId, frameId: 'parse-user', messageId: 'parse-user', blockIndex: 0, parentToolUseId: null, children: [], kind: 'user-text' as const, role: 'user' as const, content: 'Inspect', isReplay: false }
  const tree = await harness.mount(<TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}><TranscriptRowsView rows={[user, value]} /></TranscriptModeContext.Provider>)
  const turn = tree.container.querySelector('.focused-fold-head')!
  if (turn.getAttribute('aria-expanded') === 'false') await click(turn)
  const step = tree.container.querySelector('.focused-step-head')
  expect(step).not.toBeNull()
  if (step!.getAttribute('aria-expanded') === 'false') await click(step!)
  const body = tree.container.querySelector('.focused-step-body')!
  expect(Boolean(body.querySelector('.code-mode-header'))).toBe(false)
  expect(body.textContent).toContain('SyntaxError: unexpected token')
})

test('Script child cards and their inspectors show host-final commands and paths, not submitted history', async () => {
  for (const name of ['Bash', 'Read']) {
    const fixture = codeModeBackgroundFixture(`final-action-${name}`)
    fixture.start('action', name, 2)
    fixture.finish('action', 'Actual child output', name === 'Read')
    const before = fixture.row()
    const submitted = before.children[0] as NestedToolUseRow
    const observed = codeModeLiveView(before)!.calls[0]!
    const input = name === 'Bash' ? { command: 'printf hook-final-command' } : { file_path: '/repo/hook-final.txt' }
    fixture.receipt(name === 'Bash' ? 'completed' : 'blocked', [{ ...observed, input, status: name === 'Bash' ? 'completed' : 'blocked' }])
    const parent = fixture.row()
    const inspector = findToolOutputRow(fixture.rows(), submitted.id)!
    const tree = await harness.mount(<>{transcript([parent])}<ToolInspector row={inspector} /></>)
    const target = name === 'Bash' ? 'hook-final-command' : 'hook-final.txt'
    const childCard = tree.container.querySelector('.code-mode-linked-call')!
    expect(childCard.textContent).toContain(target)
    expect(childCard.textContent).toContain('Actual child output')
    expect(childCard.textContent).not.toContain('test -e /repo/a')
    expect(tree.container.querySelector('.tool-output-target')?.textContent).toContain(target)
    expect(parent.children[0]).toBe(submitted)
    expect(submitted.input).toEqual(name === 'Bash' ? { command: 'test -e /repo/a' } : { file_path: '/repo/a' })
    expect(inspector.result).toBe(submitted.result)
    expect(inspector.id).toBe(submitted.id)
    await tree.unmount()
  }
})

test('omitted final inputs are explicit in Script child and inspector without original-action fallback', async () => {
  const fixture = codeModeBackgroundFixture('omitted-action-dom')
  fixture.start('omitted', 'Bash', 2)
  fixture.finish('omitted', 'Actual child output')
  const submitted = fixture.row().children[0] as NestedToolUseRow
  const observed = codeModeLiveView(fixture.row())!.calls[0]!
  fixture.receipt('completed', [{ ...observed, input: { omitted: true, reason: 'Final executable input display limit', bytes: 70000 }, inputOmission: { bytes: 70000 } }])
  const inspector = findToolOutputRow(fixture.rows(), submitted.id)!
  const tree = await harness.mount(<>{transcript([fixture.row()])}<ToolInspector row={inspector} /></>)
  expect(tree.container.querySelector('.code-mode-linked-call .code-mode-input-note')?.textContent).toBe('Final input is too large to display')
  expect(tree.container.querySelector('aside .code-mode-input-note')?.textContent).toBe('Final input is too large to display')
  expect(tree.container.textContent).not.toContain('test -e /repo/a')
  expect(submitted.input.command).toBe('test -e /repo/a')
})

function sourceWorkspace(value: NestedToolUseRow) {
  return <ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}>
    <SubagentWorkspace dock={{ active: [], finished: [], chipFaces: [], nextUpdateAt: null }} collapsed={false}
      onCollapsedChange={() => {}} onClearFinished={() => {}} onDetailsVisibleChange={() => {}}
      onFallback={() => {}} onOpenWorkers={() => {}} rows={[value]} cwd={null}>
      <main className="session-pane"><TranscriptRowsView rows={[value]} /></main>
    </SubagentWorkspace>
  </ToolsExpandedContext.Provider>
}

test('guest MCP arguments that resemble omission control remain visible data without omission UI', async () => {
  const fixture = codeModeBackgroundFixture('guest-omission-data-dom')
  const input = { omitted: true, reason: 'Final executable input display limit', bytes: 1, file_path: '/actual-target', inputOmission: { bytes: 90000 } }
  fixture.start('save', 'mcp__fixture__save', 2)
  fixture.finish('save', JSON.stringify(input))
  const submitted = fixture.row().children[0] as NestedToolUseRow
  const observed = codeModeLiveView(fixture.row())!.calls[0]!
  fixture.receipt('completed', [{ ...observed, input }])
  const inspector = findToolOutputRow(fixture.rows(), submitted.id)!
  const tree = await harness.mount(<>{transcript([fixture.row()])}<ToolInspector row={inspector} /></>)
  expect(inspector.input).toEqual(input)
  expect(inspector.codeModeInputOmitted).toBeUndefined()
  expect(Boolean(tree.container.querySelector('.code-mode-input-note'))).toBe(false)
  expect(tree.container.textContent).toContain('/actual-target')
  expect(tree.container.textContent).toContain('omitted')
})

test('genuine host omission UI clears when the canonical input becomes small', async () => {
  const fixture = codeModeBackgroundFixture('host-omission-clearing-dom')
  fixture.start('save', 'Bash', 2)
  fixture.finish('save', 'Actual child output')
  const submitted = fixture.row().children[0] as NestedToolUseRow
  const observed = codeModeLiveView(fixture.row())!.calls[0]!
  fixture.receipt('completed', [{ ...observed, input: { omitted: true, reason: 'Final executable input display limit', bytes: 90000 }, inputOmission: { bytes: 90000 } }])
  const view = () => <>{transcript([fixture.row()])}<ToolInspector row={findToolOutputRow(fixture.rows(), submitted.id)} /></>
  const tree = await harness.mount(view())
  expect(tree.container.querySelectorAll('.code-mode-input-note')).toHaveLength(2)
  fixture.receipt('completed', [{ ...observed, input: { command: 'printf small-final-input' } }])
  await tree.render(view())
  expect(Boolean(tree.container.querySelector('.code-mode-input-note'))).toBe(false)
  expect(tree.container.querySelector('.code-mode-linked-call')?.textContent).toContain('small-final-input')
  expect(tree.container.querySelector('.tool-output-target')?.textContent).toContain('small-final-input')
  expect(submitted.input.command).toBe('test -e /repo/a')
})
