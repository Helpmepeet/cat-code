import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CodeModeResult } from './codeModeHost.js'
import type { CodeModeCall } from './codeModeDispatch.js'
import type { ToolUseContext } from '../../Tool.js'

const fixture = await mkdtemp(join(tmpdir(), 'script-receipt-'))
await import('../../tools.js')
const { getOriginalCwd, setOriginalCwd } = await import('../../bootstrap/state.js')
const { formatCodeModeReceipt, deliverCodeModeOutput } = await import('./codeModeReceipt.js')
const { appendPostCompactRuntimeAttachments, buildPostCompactMessages } = await import('../../services/compact/compact.js')
const { createUserMessage, normalizeMessagesForAPI } = await import('../../utils/messages.js')
const { getToolResultPath, enforceToolResultBudget, createContentReplacementState, getPerMessageBudgetLimit } = await import('../../utils/toolResultStorage.js')

let oldConfig: string | undefined
let previousCwd: string
beforeEach(() => {
  oldConfig = process.env.CLAUDE_CONFIG_DIR
  previousCwd = getOriginalCwd()
  process.env.CLAUDE_CONFIG_DIR = fixture
  // Project storage is memoized by original cwd for the lifetime of a session.
  setOriginalCwd(fixture)
})
afterEach(() => {
  setOriginalCwd(previousCwd)
  if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfig
})
afterAll(async () => { await rm(fixture, { recursive: true, force: true }) })

const result: CodeModeResult = {
  kind: 'code-mode', cellId: 'test-cell', generation: 'test-generation', code: '',
  description: 'fixture', status: 'failed', error: 'AFTER_WRITE', output: '',
  calls: [], changedFiles: [{ path: '/fixture/partial.txt' }],
}

test('receipts distinguish skipped decisions and running calls from failures', () => {
  const calls: CodeModeCall[] = [
    { toolUseId: 'done', name: 'Read', status: 'completed', input: {} },
    { toolUseId: 'skip', name: 'Bash', status: 'skipped', input: {}, error: 'Skipped' },
    { toolUseId: 'deny', name: 'Write', status: 'blocked', input: {}, error: 'Denied' },
    { toolUseId: 'pending', name: 'Grep', status: 'running', input: {} },
  ]
  const decisions = new Map([[calls[1]!, 'Skipped'], [calls[2]!, 'Denied']])
  for (const background of [false, true]) {
    const { receipt } = formatCodeModeReceipt({ ...result, calls }, '', background, decisions, new Map(), [])
    expect(receipt).toContain('1 child call completed; 1 failed, blocked, or cancelled. 1 skipped. 1 still pending.')
    if (background) expect(receipt).toContain('1 child permission decision refused execution.')
    else expect(receipt).toContain('Bash (skipped)')
  }
  const skipped = formatCodeModeReceipt({ ...result, calls: [calls[1]!] }, '', true,
    new Map([[calls[1]!, 'Skipped']]), new Map(), [])
  expect(skipped.receipt).toContain('0 child calls completed; 0 failed, blocked, or cancelled. 1 skipped.')
  expect(skipped.receipt).not.toContain('refused execution')
})

test('child errors, saved references and omitted file paths leave space for outcome and counts', () => {
  const calls: CodeModeCall[] = Array.from({ length: 6 }, (_, i) => ({
    toolUseId: String(i), name: 'Bash', status: 'failed', input: {},
    error: `child error ${i}`, outcomeUnknown: i === 0 || undefined,
    ...(i < 5 ? { savedOutput: { path: `/fixture/output-${i}`, bytes: i + 10 } } : {}),
  }))
  const changedFiles = Array.from({ length: 140 }, (_, i) => ({ path: `/fixture/${'a'.repeat(200)}/${i}` }))
  const format = (background: boolean) => formatCodeModeReceipt(
    { ...result, calls, changedFiles }, 'selected', background, new Map(), new Map([['16 pending requests', 1]]), [],
  )
  const { receipt } = format(false)
  expect(receipt).toContain('2 additional child error details omitted')
  expect(receipt).toContain('1 additional saved-output reference omitted')
  expect(receipt).toContain('1 request refused before dispatch')
  expect(receipt).toContain('Effects are unknown for 1 child call')
  expect(receipt).toContain('AFTER_WRITE')
  expect(receipt).toContain('additional changed-file paths omitted')
  expect(receipt).not.toContain('call ledger')
  expect(receipt.length).toBeLessThan(16_384)
  expect(format(true).receipt).not.toContain('/fixture/output-')
  expect(format(true).selected).toContain('/fixture/output-4')
})

test('background permission explanations and requested tool names require review, while host decisions survive', () => {
  const call: CodeModeCall = { toolUseId: 'child', name: 'fixture-private-name', input: {}, status: 'blocked' }
  const reason = 'Permission decision with fixture-private-detail'
  const notice = 'Interpreter state was reset; prior variables are unavailable.'
  const formatted = formatCodeModeReceipt({ ...result, error: reason, calls: [call] }, '', true,
    new Map([[call, reason]]), new Map(), [], [notice], { pendingAtFailure: new Set([call.toolUseId]) })
  expect(formatted.receipt).toContain('[Code Mode] failed')
  expect(formatted.receipt).toContain('1 child permission decision refused execution')
  expect(formatted.receipt).toContain(notice)
  expect(formatted.receipt).not.toContain('fixture-private')
  expect(formatted.backgroundDiagnostics).toContain('Awaiting results at failure: #1 fixture-private-name')
  expect(formatted.backgroundDiagnostics).toContain(reason)
  expect(formatted.backgroundDiagnostics).toContain(call.name)
})

test('only selected text is saved, and a storage failure still delivers the receipt', async () => {
  const { receipt } = formatCodeModeReceipt(result, '', false, new Map(), new Map(), [])
  const selected = 'x'.repeat(60_000)
  const id = 'saved-selection'
  const path = getToolResultPath(id, false)
  expect(path.startsWith(fixture)).toBe(true)
  const saved = await deliverCodeModeOutput(selected, receipt, id)
  expect(await readFile(path, 'utf8')).toBe(selected)
  expect(saved).toContain(path)
  expect(saved).toEndWith(receipt)
  expect(saved.length).toBeLessThan(4000)
  // A missing nested parent exercises the ordinary filesystem failure path.
  const failed = await deliverCodeModeOutput(selected, receipt, 'absent/selection')
  expect(failed).toContain('could not be saved')
  expect(failed).not.toContain('Full output saved')
  expect(failed).toEndWith(receipt)
})

test('an uncut note cannot refer to a stale file or symlink at the artifact path', async () => {
  const staleId = 'uncut-stale-receipt-fixture'
  const symlinkId = 'uncut-symlink-receipt-fixture'
  const stale = getToolResultPath(staleId, false)
  const untrustedLink = getToolResultPath(symlinkId, false)
  const selected = 'approved selection'
  await mkdir(dirname(stale), { recursive: true })
  // Equal byte size alone cannot establish selection identity.
  await writeFile(stale, 'x'.repeat(selected.length))
  const target = join(fixture, 'same-bytes.txt')
  await writeFile(target, selected)
  await symlink(target, untrustedLink)
  for (const artifactId of [staleId, symlinkId]) {
    const output = await deliverCodeModeOutput(selected, 'host receipt', 'reused-cell-id', 20, {
      preview: 'approved preview', allowUncut: true, artifactId,
    })
    expect(output).toContain('could not be saved')
    expect(output).toContain('approved preview')
    expect(output).not.toContain(getToolResultPath(artifactId, false))
  }
  expect(await readFile(stale, 'utf8')).toBe('x'.repeat(selected.length))
  expect(await readFile(target, 'utf8')).toBe(selected)
})

test('message-level persistence and repeated compact strategies preserve host evidence without child or guest data', async () => {
  const { receipt } = formatCodeModeReceipt(result, '', false, new Map(), new Map(), [])
  const selected = 'private-selection'.padEnd(getPerMessageBudgetLimit() + 10, 'x')
  const original = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: result.cellId, content: `${selected}\n\n${receipt}`, is_error: true }],
  })
  original.codeModeReceipt = { cellId: result.cellId, text: receipt }
  const reduced = await enforceToolResultBudget([original], createContentReplacementState())
  expect(reduced.newlyReplaced).toHaveLength(1)
  expect(reduced.newlyReplaced[0]!.replacement).toEndWith(receipt)
  expect(await readFile(getToolResultPath(result.cellId, false), 'utf8')).toBe(selected)
  const virtual = createUserMessage({ content: 'private-child', isVirtual: true })
  virtual.codeModeReceipt = { cellId: 'hidden', text: 'private-child' }
  let messages = [...reduced.messages, virtual]
  const context = { messages, options: {}, getAppState: () => ({ tasks: {} }) } as unknown as ToolUseContext
  for (let round = 0; round < 2; round++) {
    const compacted = await appendPostCompactRuntimeAttachments({
      boundaryMarker: { type: 'system', uuid: `boundary-${round}`, subtype: 'compact_boundary' },
      summaryMessages: [createUserMessage({ content: 'summary', isCompactSummary: true })],
      attachments: [], hookResults: [],
    }, context, messages)
    messages = buildPostCompactMessages(compacted)
    const api = JSON.stringify(normalizeMessagesForAPI(messages))
    expect(api).toContain('AFTER_WRITE')
    expect(api).toContain('/fixture/partial.txt')
    expect(api).not.toContain('private-selection')
    expect(api).not.toContain('private-child')
  }
})

test.each(['uncaught failure', 'permission interrupt'] as const)('a late approval and queued Write remain cancelled after %s', async mode => {
  const { CodeModeDispatch } = await import('./codeModeDispatch.js')
  const { FileWriteTool } = await import('../FileWriteTool/FileWriteTool.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const { createFileStateCacheWithSizeLimit } = await import('../../utils/fileStateCache.js')
  let state = getDefaultAppState()
  const context = {
    options: { commands: [], debug: false, mainLoopModel: 'claude-sonnet-4-5', tools: [FileWriteTool],
      agentDefinitions: { activeAgents: [] }, mcpClients: [], mcpResources: {}, isNonInteractiveSession: true },
    abortController: new AbortController(), readFileState: createFileStateCacheWithSizeLimit(10), messages: [],
    getAppState: () => state, setAppState: (update: (s: typeof state) => typeof state) => { state = update(state) },
    setInProgressToolUseIDs() {}, setResponseLength() {}, updateFileHistoryState() {}, updateAttributionState() {},
  } as unknown as ToolUseContext
  const entered = Promise.withResolvers<AbortController>()
  const decision = Promise.withResolvers<void>()
  const dispatch = new CodeModeDispatch(context, async (_tool, input, childContext) => {
    entered.resolve(childContext.abortController)
    await decision.promise
    return { behavior: 'allow', updatedInput: input }
  }, { cellId: 'held-write', generation: 'g' }, async () => {}, async () => {})
  const path = join(fixture, 'held-write.txt')
  const attempt = dispatch.call('Write', { file_path: path, content: 'fixture' }).catch(error => error)
  const nextPath = join(fixture, 'queued-write.txt')
  const queued = dispatch.call('Write', { file_path: nextPath, content: 'fixture' }).catch(error => error)
  const child = await entered.promise
  if (mode === 'uncaught failure') dispatch.failCell()
  else child.abort('permission_interrupt')
  expect(child.signal.aborted).toBe(true)
  expect(context.abortController.signal.aborted).toBe(mode === 'permission interrupt')
  decision.resolve()
  await Promise.all([attempt, queued])
  await dispatch.settle()
  expect(dispatch.calls.map(call => call.status)).toEqual(['cancelled', 'cancelled'])
  if (mode === 'uncaught failure') expect(dispatch.pendingAtFailure?.size).toBe(0)
  expect(await Bun.file(path).exists()).toBe(false)
  expect(await Bun.file(nextPath).exists()).toBe(false)
})

test('TaskOutput keeps the terminal receipt while truncating a long authorized selection', async () => {
  const { TaskOutputTool } = await import('../TaskOutputTool/TaskOutputTool.js')
  const { projectCodeModeTaskOutput } = await import('../../tasks/CodeModeTask.js')
  const { receipt } = formatCodeModeReceipt(result, '', false, new Map(), new Map(), [])
  const selected = 'x'.repeat(200_000)
  const projection = projectCodeModeTaskOutput({
    cellId: result.cellId, generation: result.generation, status: 'failed', settled: true, delivery: 'delivered',
    receipt: { ...result, receipt, output: `${selected}\n\n${receipt}` }, cancellationRequested: false,
  } as Parameters<typeof projectCodeModeTaskOutput>[0])
  expect(projection.receipt).toBe(receipt)
  const block = TaskOutputTool.mapToolResultToToolResultBlockParam({
    retrieval_status: 'success',
    task: { task_id: 'fixture-task', task_type: 'code_mode', status: 'failed', description: '',
      output: JSON.stringify(projection), scriptReceipt: { cellId: result.cellId, text: receipt } },
  }, 'poll')
  expect(block.content).toEndWith(receipt)
  expect(block.content).toContain('Truncated')
  expect(block.content).not.toContain(selected)
})

test('only wire-visible tool results share a message budget, even across a Script audit', async () => {
  const { createAssistantMessage } = await import('../../utils/messages.js')
  const { reconstructContentReplacementState } = await import('../../utils/toolResultStorage.js')
  const codeMode = { cellId: 'audit-budget', generation: 'budget-generation' }
  const child = createAssistantMessage({ codeMode, content: [{ type: 'tool_use', id: 'audit-child', name: 'Read', input: {} }] })
  const limit = getPerMessageBudgetLimit()
  const audit = createUserMessage({ codeMode, content: [{ type: 'tool_result', tool_use_id: 'audit-child', content: 'x'.repeat(limit + 1) }] })
  const visible = (id: string, size: number) => createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: id, content: 'y'.repeat(size) }],
  })
  const messages = [visible('first-selection', Math.ceil(limit * .65)), child, audit, visible('second-selection', Math.ceil(limit * .55))]
  const state = createContentReplacementState()
  const reduced = await enforceToolResultBudget(messages, state)
  expect(reduced.newlyReplaced.map(entry => entry.toolUseId)).toEqual(['first-selection'])
  expect(reduced.messages[2]).toBe(audit)
  expect(state.seenIds.has('audit-child')).toBe(false)
  const restored = reconstructContentReplacementState(messages, [
    ...reduced.newlyReplaced,
    { kind: 'tool-result', toolUseId: 'audit-child', replacement: 'legacy audit replacement' },
  ])
  expect(restored.seenIds).toEqual(new Set(['first-selection', 'second-selection']))
  expect(restored.replacements.has('audit-child')).toBe(false)
})
