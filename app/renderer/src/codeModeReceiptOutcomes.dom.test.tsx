import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { SDKMessage } from '@cat-code/engine/sdk'
import { PROTOCOL_VERSION, type ServerFrame } from '../../shared/protocol.js'
import type { CodeModeEnvelope } from './codeMode.js'
import { codeModeDisplayOutput } from './codeModeDisplayOutput.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { summarizeFocusedWork } from './focusedTranscriptLayout.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import { createTranscriptState, projectServerFrames, selectNestedTranscriptRows } from './transcriptProjector.js'
import { TranscriptRowsView } from './TranscriptView.js'

let dom: DomTestHarness
beforeAll(async () => { dom = await createDomTestHarness() })
afterAll(async () => { await dom.teardown() })

const sessionId = 'script-outcome'

function script() {
  const cellId = 'test-script-call'
  const generation = '70372c93-b997-4a64-9be1-55237766ff66'
  const taskId = 'test-script-task'
  const input = { code: '1 + 1', description: 'Check Script transcript' }
  const message = (uuid: string, data: object) => ({
    uuid, session_id: sessionId, parent_tool_use_id: null, ...data,
  }) as SDKMessage
  const use = message('script-use', {
    type: 'assistant',
    message: { id: 'script-assistant', role: 'assistant', content: [{ type: 'tool_use', id: cellId, name: 'REPL', input }] },
  })
  const receipt = (patch: Partial<CodeModeEnvelope>) => ({
    kind: 'code-mode' as const, cellId, generation, ...input,
    status: 'completed' as const, output: '', calls: [], changedFiles: [], ...patch,
  })
  const result = (audit: CodeModeEnvelope) => message('script-result', {
    type: 'user', tool_use_result: audit,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: cellId, content: audit.output, ...(audit.status === 'blocked' ? { is_error: true } : {}) }] },
  })
  const notification = (uuid: string, audit: CodeModeEnvelope, summary = 'Script finished') => message(uuid, {
    type: 'user', tool_use_result: audit, isSynthetic: true,
    origin: { kind: 'task-notification', taskId: audit.taskId, taskType: 'code_mode', toolUseId: cellId, status: audit.status, summary },
    message: { role: 'user', content: audit.output },
  })
  return { cellId, generation, taskId, use, receipt, result, notification }
}

function project(messages: SDKMessage[], replay = true) {
  const ready = {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId, engineSessionId: sessionId,
    payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false, abort: { status: 'idle' },
      goalSnapshot: null, pendingPermissionRequests: [] },
  } as unknown as ServerFrame
  const frames: ServerFrame[] = messages.map(message => ({
    kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId, ...(replay ? { replay: true } : {}),
    event: { type: 'message', message },
  }))
  return selectNestedTranscriptRows(projectServerFrames(createTranscriptState(), [ready, ...frames]), sessionId)
}

function view(rows: ReturnType<typeof project>) {
  return <ToolsExpandedContext.Provider value={{ expanded: true, setExpanded() {} }}>
    <TranscriptRowsView rows={rows} cwd="/repo" />
  </ToolsExpandedContext.Provider>
}

test('an otherwise empty completed Script shows a bounded result without a separate control', async () => {
  const { cellId, generation, use, receipt, result } = script()
  const footer = `[Code Mode] completed; cell ${cellId}; generation ${generation}.\n0 child calls completed; 0 failed, blocked, or cancelled.`
  const output = 'The script returned a useful result.\n' + 'x'.repeat(500) + '\nTrailing content'
  const tree = await dom.mount(view(project([use, result(receipt({ output: output + '\n\n' + footer }))])))
  const body = () => tree.container.querySelector('.code-mode-body')!
  expect(body().textContent).toContain('The script returned a useful result.')
  expect(body().textContent?.length).toBeLessThanOrEqual(321)
  expect(body().textContent).not.toContain('[Code Mode]')
  expect(body().textContent).not.toContain('Trailing content')
  expect(body().querySelector('button')).toBeNull()
  await tree.render(view(project([use, result(receipt({ output: footer }))])))
  expect(body().textContent).toBe('No child calls ran.')
  await tree.unmount()
})

test('the displayed result recognizes both generations of skipped-call summaries and retains mismatches', () => {
  const { cellId, generation, receipt } = script()
  const header = `kept\n\n[Code Mode] blocked; cell ${cellId}; generation ${generation}.\n`
  const display = (summary: string) => codeModeDisplayOutput(receipt({
    status: 'blocked', output: header + summary, calls: [
      { toolUseId: 'done', name: 'Read', input: {}, status: 'completed' },
      { toolUseId: 'skip', name: 'Bash', input: {}, status: 'skipped' },
    ],
  }), new Set())
  expect(display('1 child calls completed; 1 failed, blocked, or cancelled.')).toBe('kept')
  expect(display('1 child call completed; 0 failed, blocked, or cancelled. 1 skipped.')).toBe('kept')
  const mismatch = '1 child call completed; 0 failed, blocked, or cancelled. 2 skipped.'
  expect(display(mismatch)).toBe(header + mismatch)
})

test('a skipped child preserves completed calls and the changed-file receipt during replay', async () => {
  const { use, receipt, result } = script()
  const audit = receipt({ status: 'blocked', error: 'Approval was skipped.', calls: [
    { toolUseId: 'done', name: 'Write', input: { file_path: '/repo/first.ts' }, status: 'completed' },
    { toolUseId: 'skipped', name: 'Bash', input: { command: 'echo skipped' }, status: 'skipped',
      result: { content: 'Skipped by the user.', isError: true, permission: 'skipped' }, error: 'Skipped by the user.' },
  ], changedFiles: [{ path: '/repo/first.ts' }] })
  const rows = project([use, result(audit)])
  expect(summarizeFocusedWork(rows)).toMatchObject({ errorCount: 0, notRunCount: 0 })
  const tree = await dom.mount(view(rows))
  expect(tree.container.querySelectorAll('.code-mode-linked-call')).toHaveLength(2)
  expect(tree.container.querySelector('.code-mode-not-run-note')?.textContent).toBe('Skipped')
  expect(tree.container.textContent).toContain('first.ts')
  await tree.unmount()
})

test('a persisted recovery receipt stays unknown until a matching terminal receipt arrives', async () => {
  const { taskId, use, receipt, result, notification } = script()
  const launch = result(receipt({ status: 'running', taskId }))
  const historical = receipt({
    status: 'failed', taskId,
    error: 'This runtime incarnation does not own or continue the prior background execution, which has no terminal receipt here. Its final outcome is unknown; recorded completed effects remain valid. No continuation was resumed or replayed.',
    calls: [{ toolUseId: 'pending-child', name: 'Bash', input: { command: 'echo example' }, status: 'failed',
      outcomeUnknown: true, error: 'Outcome unknown in this runtime incarnation; effects may have occurred' }],
  })
  const recovered = notification('recovered', historical, 'Background Script outcome unknown')
  const unrelated = notification('unrelated', receipt({ taskId: 'unrelated-task' }))
  const initial = project([use, launch, recovered, unrelated])
  expect(initial.find(row => row.kind === 'tool-use')).toMatchObject({
    status: 'error', result: { isError: true, codeMode: { status: 'failed', taskId } },
  })
  expect(summarizeFocusedWork(initial)).toMatchObject({ errorCount: 0, detachedScriptStatus: 'unknown outcome for 1 script' })
  const tree = await dom.mount(view(initial))
  expect(tree.container.querySelector('.code-mode-header .code-mode-status')?.textContent).toBe('Outcome unknown')
  expect(tree.container.querySelector('.code-mode-single .code-mode-status')?.textContent).toBe('Outcome unknown')
  expect(tree.container.querySelector('.code-mode-header')?.textContent).not.toContain('Failed')
  await tree.render(view(project([use, launch, notification('failed', historical)])))
  expect(tree.container.querySelector('.code-mode-header .code-mode-status')?.textContent).toBe('Script failed')
  const final = notification('completed', receipt({ taskId }))
  for (const messages of [[use, launch, recovered, final], [use, launch, final, recovered]]) {
    const rows = project(messages, false)
    expect(summarizeFocusedWork(rows)).toMatchObject({ errorCount: 0, detachedScriptStatus: '' })
    await tree.render(view(rows))
    expect(tree.container.querySelector('.code-mode-header [aria-label="Completed"]')).toBeNull()
    expect(tree.container.querySelector('.code-mode-header .code-mode-status')).toBeNull()
  }
  await tree.unmount()
})
