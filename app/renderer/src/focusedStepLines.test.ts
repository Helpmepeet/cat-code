import { expect, test } from 'bun:test'
import type { CodeModeCall, CodeModeEnvelope } from './codeMode.js'
import { focusedStepLines, netChangedFiles, scriptEnding, scriptTitle, type StepLine } from './focusedStepLines.js'
import { deriveToolFamily, type NestedToolUseRow, type ToolDiffProjection } from './transcriptProjector.js'

type Call = { name: string; input: Record<string, unknown>; content?: string; diff?: ToolDiffProjection; status?: CodeModeCall['status']; error?: string; result?: unknown }
const base = (id: string) => ({ id, sessionId: 's', messageId: id, frameId: id, blockIndex: 0, children: [], agentCompletion: null })
let serial = 0

function toolRow(call: Call, id: string, parent: string | null): NestedToolUseRow {
  const failed = call.status === 'failed'
  return { ...base(id), kind: 'tool-use', parentToolUseId: parent, toolUseId: id, toolName: call.name, toolFamily: deriveToolFamily(call.name), input: call.input,
    status: call.status === 'running' ? 'pending' : failed ? 'error' : 'success',
    ...(parent ? { codeMode: { cellId: parent, generation: 'g' } } : {}),
    result: call.status === 'running' ? null : { content: call.content ?? '', isError: failed, diff: call.diff ?? null } } as NestedToolUseRow
}

function script(calls: Call[], cell: Partial<CodeModeEnvelope> = {}): NestedToolUseRow {
  const id = 'script-' + ++serial
  const children = calls.map((call, index) => toolRow(call, id + '-' + index, id))
  const audit: CodeModeEnvelope = { kind: 'code-mode', cellId: id, generation: 'g', description: 'Do the work', code: '', status: 'completed', output: '', changedFiles: [], ...cell,
    calls: calls.map((call, index) => ({ toolUseId: id + '-' + index, name: call.name, input: call.input, status: call.status ?? 'completed', ...(call.error ? { error: call.error } : {}), ...(call.result ? { result: call.result } : {}) })) }
  return { ...toolRow({ name: 'REPL', input: { description: audit.description, code: '' } }, id, null), children,
    status: audit.status === 'failed' ? 'error' : 'success', result: { content: '', isError: audit.status === 'failed', diff: null, codeMode: audit } } as NestedToolUseRow
}

const read = (path: string, extra = {}): Call => ({ name: 'Read', input: { file_path: path, ...extra }, content: '1\tx' })
const edit = (path: string, from: string, to: string): Call => ({ name: 'Edit', input: { file_path: path }, content: 'ok',
  diff: { filePath: path, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-' + from, '+' + to] }] } })
const bash = (command: string, content = '', extra: Partial<Call> = {}): Call => ({ name: 'Bash', input: { command }, content, ...extra })
const brief = (line: StepLine) => line.kind === 'file' ? 'edit ' + line.path + ' +' + line.additions + ' -' + line.deletions
  : line.kind === 'command' ? '$ ' + line.short : line.kind === 'look' ? line.verb + ' ' + line.target + (line.range ? ' ' + line.range : '') : line.row.toolName
const briefs = (row: NestedToolUseRow) => focusedStepLines(row).map(brief)

test('lines follow the order the work happened in', () => {
  expect(briefs(script([read('/a.ts'), edit('/a.ts', 'one', 'two'), read('/b.ts', { offset: 10, limit: 5 }), edit('/b.ts', 'x', 'y'), bash('bun test ./a.test.ts 2>&1 | tail -5', ' 3 pass')])))
    .toEqual(['Read /a.ts', 'edit /a.ts +1 -1', 'Read /b.ts 10–14', 'edit /b.ts +1 -1', '$ bun test ./a.test.ts'])
})

test('back-to-back edits to one file are one change; an edit after a test is its own line', () => {
  expect(briefs(script([edit('/a.ts', 'one', 'two'), edit('/b.ts', 'x', 'y'), edit('/a.ts', 'two', 'three'), bash('bun test'), edit('/a.ts', 'three', 'four')])))
    .toEqual(['edit /a.ts +1 -1', 'edit /b.ts +1 -1', '$ bun test', 'edit /a.ts +1 -1'])
})

test('shell reads and searches become lines, with the whole output as a fallback', () => {
  const lines = focusedStepLines(script([bash("sed -n '3,4p' a.ts; rg -n nine b.ts", 'three\nfour\n9:nine')]))
  expect(lines.map(brief)).toEqual(['Read a.ts 3–4', 'Searched nine'])
  expect(lines.map(line => line.kind === 'look' && line.output)).toEqual(['3\tthree\n4\tfour', '9:nine'])
  expect(new Set(lines.map(line => line.key)).size).toBe(2)
})

test('a call that did not finish never reads as done', () => {
  const states = (calls: Call[]) => focusedStepLines(script(calls)).map(line => line.state)
  expect(states([bash('bun run dev', 'Command running in background with ID: b1')])).toEqual(['background'])
  expect(states([bash('bun test', '', { status: 'running' })])).toEqual(['running'])
  expect(states([bash('rm -rf x', '', { status: 'blocked', error: 'Denied by Auto Mode. Too broad.' })])).toEqual(['blocked'])
  expect(states([bash('git push', '', { status: 'cancelled' })])).toEqual(['stopped'])
  const failed = focusedStepLines(script([{ name: 'Edit', input: { file_path: '/a.ts' }, status: 'failed', content: 'Text not found.', error: 'Text not found.' }]))[0]!
  expect([failed.kind, failed.state, failed.reason]).toEqual(['file', 'failed', 'Text not found.'])
})

test('a call with its own surface keeps it', () => {
  expect(briefs(script([{ name: 'WebSearch', input: { query: 'bun' } }, { name: 'Agent', input: { description: 'Review' } }]))).toEqual(['WebSearch', 'Agent'])
})

test('a Script that broke in its own code says so, and what it had changed', () => {
  const broken = script([edit('/a.ts', 'one', 'two'), edit('/b.ts', 'x', 'y')], { status: 'failed', error: 'Exact anchor not found in the file.', line: 12 })
  expect(scriptEnding(broken, focusedStepLines(broken))).toEqual({ label: 'Stopped partway after changing 2 files', reason: 'Line 12: Exact anchor not found in the file.', tone: 'bad' })
  const failing = script([bash('bun run build', 'boom', { status: 'failed', error: 'boom' })], { status: 'failed', error: 'Bash failed: boom' })
  expect(scriptEnding(failing, focusedStepLines(failing))).toEqual({ label: 'Script failed', reason: null, tone: 'bad' })
  expect(scriptEnding(script([read('/a.ts')]), [])).toBeNull()
  expect(scriptEnding(script([], { status: 'cancelled' }), [])?.label).toBe('Stopped')
})

test('a Script without a description is named from its work', () => {
  const title = (calls: Call[], description = '') => { const row = script(calls, { description }); return scriptTitle(row, focusedStepLines(row)) }
  expect(title([read('/x/a.css'), read('/x/b.css')])).toBe('Read a.css and b.css')
  expect(title([read('/a'), read('/b'), read('/c'), read('/d')])).toBe('Read a, b and 2 more')
  expect(title([read('/a.ts'), edit('/a.ts', 'x', 'y')])).toBe('Edited a.ts')
  expect(title([bash('rg -n needle src', '1:needle')])).toBe('Searched for needle')
  expect(title([], 'Script')).toBe('Worked on saved values')
  expect(title([], 'Check the plan')).toBe('Check the plan')
})

test('a turn lists what it left changed, not every edit on the way', () => {
  const net = (rows: NestedToolUseRow[]) => netChangedFiles(rows).map(file => [file.path, file.additions, file.deletions])
  expect(net([script([edit('/r/a.ts', 'one', 'two')]), script([edit('/r/a.ts', 'two', 'one'), edit('/r/b.ts', 'x', 'y')])])).toEqual([['/r/b.ts', 1, 1]])
  // Something else changed the file in between, so the edits are counted as they were made.
  expect(net([script([edit('/r/a.ts', 'one', 'two')]), script([edit('/r/a.ts', 'other', 'three')])])).toEqual([['/r/a.ts', 2, 2]])
  expect(net([script([edit('/tmp/x.ts', 'a', 'b'), edit('/r/a.ts', 'x', 'y')])])).toEqual([['/r/a.ts', 1, 1]])
  expect(net([script([], { changedFiles: [{ path: '/r/c.ts', additions: 4, deletions: 2 }] })])).toEqual([['/r/c.ts', 4, 2]])
})
