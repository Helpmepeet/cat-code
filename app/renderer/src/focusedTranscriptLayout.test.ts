import { describe, expect, test } from 'bun:test'
import type { NestedToolUseRow, NestedTranscriptRow, ToolDiffProjection, ToolFamily } from './transcriptProjector.js'
import type { CodeModeCall, CodeModeEnvelope } from './codeMode.js'
import { codeModeSteps } from './codeModeSteps.js'
import { deriveFocusedSegments, deriveFocusedTranscript, focusedNamedCall, isFocusedDeliverable, summarizeFocusedWork, type FocusedTranscriptItem } from './focusedTranscriptLayout.js'

const base = (id: string) => ({ id, frameId: id, sessionId: 's', messageId: id, blockIndex: 0, parentToolUseId: null, children: [] })
const user = (id = 'u'): NestedTranscriptRow => ({ ...base(id), kind: 'user-text', role: 'user', content: 'Go', isReplay: false })
const text = (id: string): Extract<NestedTranscriptRow, { kind: 'assistant-text' }> => ({ ...base(id), kind: 'assistant-text', role: 'assistant', content: id })
const tool = (id = 't', family: ToolFamily = 'read'): NestedTranscriptRow => ({
  ...base(id), kind: 'tool-use', toolUseId: id, toolName: family, toolFamily: family,
  input: { file_path: '/a', command: 'bun test', pattern: 'needle' }, status: 'success', result: null, agentCompletion: null,
})
const result = (isError = false): Extract<NestedTranscriptRow, { kind: 'result' }> => ({ ...base('r'), kind: 'result', subtype: isError ? 'error' : 'success', isError, errors: [], durationMs: 1234 })
const groups = (rows: readonly NestedTranscriptRow[], live = false) => deriveFocusedTranscript(rows, live).filter(x => x.kind === 'focused-turn')

const rowsOf = (item: FocusedTranscriptItem) => item.kind === 'focused-files' ? [] : item.rows

describe('focused transcript layout', () => {
  test('new live-tail arrays preserve historical models through insertion and resets', () => {
    const history = [user('old'), tool('old-call'), text('old-answer'), result()]
    const tail = [user('new'), tool('new-call'), text('stream')]
    const before = groups([...history, ...tail], true)
    const after = groups([...history, ...tail.slice(0, -1), { ...text('stream'), content: 'more' }], true)
    expect(after[0]).toBe(before[0])
    expect(after[0]!.segments).toBe(before[0]!.segments)
    expect(after[1]).not.toBe(before[1])
    expect(after[1]!.segments[0]).toBe(before[1]!.segments[0])
    const inserted = [user('earlier'), tool('earlier-call'), text('earlier-answer'), result()]
    expect(groups([...inserted, ...history, ...tail], true)[1]).toBe(before[0])
    expect(deriveFocusedTranscript([], false)).toEqual([])
    const reset = groups(history.map(row => ({ ...row })))
    expect(reset[0]).not.toBe(before[0])
    expect(reset[0]).toEqual(before[0])
  })

  test('fragment changes invalidate only changed groups, including mutable divider sets', () => {
    const first = tool('first'), second = tool('second'), third = tool('third')
    const notice: NestedTranscriptRow = { ...base('divider'), kind: 'system-notice', noticeType: 'provider_error', content: 'notice' }
    const rows = [user(), first, second, notice, third, text('answer'), result()]
    const dividers = new Set<string>()
    const before = deriveFocusedTranscript(rows, false, dividers).filter(x => x.kind === 'focused-turn')
    dividers.add(first.id)
    const split = deriveFocusedTranscript([...rows], false, dividers).filter(x => x.kind === 'focused-turn')
    expect(split).toHaveLength(3)
    expect(split[0]).not.toBe(before[0])
    expect(split[2]).toBe(before[1])
    expect(split.flatMap(item => item.rows)).toEqual([first, second, third])
    dividers.clear()
    const restored = deriveFocusedTranscript(rows, false, dividers).filter(x => x.kind === 'focused-turn')
    expect(restored.map(item => item.rows)).toEqual(before.map(item => item.rows))
    expect(restored[1]).toBe(before[1])
  })

  test('a finished turn ends with one list of the files it changed, whatever split its work', () => {
    const edit = (id: string, path: string) => ({ ...tool(id, 'edit'), input: { file_path: path }, result: { content: 'ok', isError: false,
      diff: { filePath: path, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+a'] }] } } }) as unknown as NestedTranscriptRow
    const answer = (id: string) => ({ ...text(id), phase: 'final_answer' as const })
    const rows = [user(), edit('one', '/repo/a.ts'), answer('first'), edit('two', '/repo/a.ts'), edit('three', '/repo/b.ts'), edit('four', '/tmp/x'), answer('last'), result()]
    const items = deriveFocusedTranscript(rows, false)
    expect(items.map(item => item.kind)).toEqual(['rows', 'focused-turn', 'rows', 'focused-turn', 'rows', 'focused-files', 'rows'])
    const files = items.find(item => item.kind === 'focused-files')!
    expect(files.kind === 'focused-files' && files.files.map(file => [file.path, file.additions])).toEqual([['/repo/a.ts', 2], ['/repo/b.ts', 1]])
    // Later messages rebuild the list of items; an unchanged turn keeps its files object.
    expect(deriveFocusedTranscript([...rows, user('next')], false).find(item => item.kind === 'focused-files')).toBe(files)
    expect(deriveFocusedTranscript(rows.slice(0, -2), true).some(item => item.kind === 'focused-files')).toBe(false)
  })

  test('result metadata and live transitions invalidate turns but retain unchanged segments', () => {
    const work = [user(), tool(), { ...text('comment'), phase: 'commentary' as const }]
    const live = groups(work, true)[0]!
    const stopped = groups([...work], false)[0]!
    expect(stopped).not.toBe(live)
    expect(stopped.segments[0]).toBe(live.segments[0])
    const done = groups([...work, result()])[0]!
    expect(done.durationMs).toBe(1234)
    expect(done.completed).toBe(false)
    const failed = groups([...work, result(true)])[0]!
    expect(failed).not.toBe(done)
    expect(failed.hasErrors).toBe(true)
    expect(failed.errorCount).toBe(0)
    const recovered = groups([...work, { ...result(), durationMs: 42 }])[0]!
    expect(recovered.hasErrors).toBe(false)
    expect(recovered.durationMs).toBe(42)
    expect(recovered.segments[0]).toBe(done.segments[0])
  })

  test('nested-agent replacements invalidate summaries without mutating old models', () => {
    const child = tool('child')
    const parent = { ...tool('agent', 'agent'), children: [child] }
    const rows = [user(), text('update'), parent, text('answer'), result()]
    const before = groups(rows)[0]!
    const failedChild = { ...child, status: 'error' as const } as NestedTranscriptRow
    const after = groups(rows.map(row => row === parent ? { ...parent, children: [failedChild] } : row))[0]!
    expect(after).not.toBe(before)
    expect(after.hasErrors).toBe(true)
    expect(after.errorCount).toBe(1)
    expect(after.toolCalls).toBe(1)
    expect(before.hasErrors).toBe(false)
    expect(after.segments[0]).toBe(before.segments[0])
    expect(after.segments[1]).not.toBe(before.segments[1])
  })

  test('live prose stays inside; successful final prose stays outside at turn end', () => {
    const rows = [user(), text('update'), tool(), text('answer')]
    const live = groups(rows, true)[0]!
    expect(live.rows.map(x => x.id)).toEqual(['update', 't', 'answer'])
    expect(live.live).toBe(true)
    expect(live.completed).toBe(false)
    expect(live.durationMs).toBeNull()
    const done = deriveFocusedTranscript([...rows, result()], false)
    const group = done.find(x => x.kind === 'focused-turn')!
    expect(group.rows.map(x => x.id)).toEqual(['update', 't'])
    if (group.kind !== 'focused-turn') throw Error('missing group')
    expect(group.completed).toBe(true)
    expect(group.durationMs).toBe(1234)
    expect(rowsOf(done.at(-1)!).map(x => x.id)).toEqual(['answer', 'r'])
    expect(group.id).toBe(live.id)
  })
  test('explicit commentary is never an answer and a partial tagged answer does not hide stopped work', () => {
    const update = { ...text('update'), phase: 'commentary' as const } as NestedTranscriptRow
    const answer = { ...text('answer'), phase: 'final_answer' as const } as NestedTranscriptRow
    const commentaryOnly = groups([user(), tool(), update, result()])[0]!
    expect(commentaryOnly.rows.map(row => row.id)).toEqual(['t', 'update'])
    expect(commentaryOnly.completed).toBe(false)
    for (const end of [result(true), { ...base('stop'), kind: 'turn-stopped' } as NestedTranscriptRow]) {
      const items = deriveFocusedTranscript([user(), update, tool(), answer, end], false)
      const work = items.find(item => item.kind === 'focused-turn')!
      expect(work.rows.map(row => row.id)).toEqual(['update', 't'])
      expect(work.kind === 'focused-turn' && work.completed).toBe(false)
      expect(rowsOf(items.at(-1)!).map(row => row.id)).toEqual(['answer', end.id])
    }
    const finalOnly = deriveFocusedTranscript([user(), answer], true)
    expect(finalOnly.flatMap(rowsOf).map(row => row.id)).toEqual(['u', 'answer'])
    expect(finalOnly.every(item => item.kind === 'rows')).toBe(true)
  })
  test('stopped, failed and no-answer turns never collapse', () => {
    for (const end of [result(true), { ...base('stop'), kind: 'turn-stopped' } as NestedTranscriptRow, result()]) {
      const group = groups([user(), text('update'), tool(), end])[0]!
      expect(group.completed).toBe(false)
      expect(group.rows.map(x => x.id)).toEqual(['update', 't'])
    }
  })
  test('multiple turns, missing user and safe boundaries retain every row', () => {
    const notice: NestedTranscriptRow = { ...base('notice'), kind: 'system-notice', noticeType: 'provider_error', content: 'Fix credentials' }
    const injected: NestedTranscriptRow = { ...base('injected'), kind: 'injected-turn', injectedKind: 'unknown', label: null, content: 'hello', isReplay: true }
    for (const boundary of [notice, injected, { ...text('hidden'), isHidden: true as const }, { ...base('history'), kind: 'history-boundary', children: [] } as unknown as NestedTranscriptRow]) {
      const rows = [user(), tool(), boundary, text('tail'), result()]
      const items = deriveFocusedTranscript(rows, false)
      expect(items.flatMap(rowsOf)).toEqual(rows)
      expect(groups(rows)[0]!.completed).toBe(boundary.kind !== 'history-boundary')
    }
    const continuation = groups([tool(), text('answer'), result()])
    expect(continuation).toHaveLength(1)
    expect(continuation[0]!.rows.map(row => row.id)).toEqual(['t'])
    expect(continuation[0]!.completed).toBe(true)
    expect(continuation[0]!.durationMs).toBeNull()
    expect(groups([user(), tool(), text('a'), result(), user('u2'), tool('t2'), text('b'), result()])).toHaveLength(2)
  })
  test('image-only and mixed submissions create a single working row immediately', () => {
    const image: NestedTranscriptRow = {
      ...base('image'), frameId: 'u', kind: 'user-image',
      source: { type: 'base64', mediaType: 'image/png', data: 'a' }, isReplay: false,
    }
    for (const submission of [[user()], [image], [image, user()], [user(), image, { ...image, id: 'image2' }]]) {
      const empty = groups(submission, true)
      expect(empty).toHaveLength(1)
      expect(empty[0]!.rows).toEqual([])
      expect(empty[0]!.live).toBe(true)
      expect(empty[0]!.completed).toBe(false)
      const working = groups([...submission, tool()], true)
      expect(working).toHaveLength(1)
      expect(working[0]!.id).toBe(empty[0]!.id)
      expect(working[0]!.rows.map(x => x.id)).toEqual(['t'])
      expect(groups(submission)).toHaveLength(0)
    }
  })
  test('control points preserve position and resume distinct focused fragments without duplicated duration', () => {
    const notice: NestedTranscriptRow = { ...base('notice'), kind: 'system-notice', noticeType: 'provider_error', content: 'Fix credentials' }
    const injected: NestedTranscriptRow = { ...base('injected'), kind: 'injected-turn', injectedKind: 'unknown', label: null, content: 'hello', isReplay: true }
    const rows = [user(), text('update'), tool(), notice, text('continued'), tool('t2'), injected, tool('t3'), text('answer')]
    const live = groups(rows, true)
    const doneRows = [...rows, result()]
    const items = deriveFocusedTranscript(doneRows, false)
    const done = groups(doneRows)
    expect(done).toHaveLength(3)
    expect(done.map(x => x.id)).toEqual(live.map(x => x.id))
    expect(new Set(done.map(x => x.id)).size).toBe(3)
    expect(done.every(x => x.completed && x.durationMs === null)).toBe(true)
    expect(done.map(x => x.toolCalls)).toEqual([1, 1, 1])
    expect(items.flatMap(rowsOf)).toEqual(doneRows)
    expect(items.filter(x => x.kind === 'rows').flatMap(x => x.rows).map(x => x.id)).toEqual(['u', 'notice', 'injected', 'answer', 'r'])
    for (const end of [result(true), { ...base('stop'), kind: 'turn-stopped' } as NestedTranscriptRow]) {
      const failed = groups([...rows, end])
      expect(failed.every(x => !x.completed)).toBe(true)
      expect(failed.at(-1)!.rows.at(-1)!.id).toBe('answer')
    }
  })
  test('display dividers split work while sharing completion evidence across the whole turn', () => {
    const rows = [user(), text('update'), tool(), text('continued'), tool('t2'), text('answer')]
    const fragmentAfter = new Set(['update', 'continued'])
    const derive = (input: NestedTranscriptRow[], live = false) => deriveFocusedTranscript(input, live, fragmentAfter)
    const focused = (input: NestedTranscriptRow[], live = false) => derive(input, live).filter(item => item.kind === 'focused-turn')
    const live = focused(rows, true)
    expect(live.map(item => item.rows.map(row => row.id))).toEqual([['update'], ['t', 'continued'], ['t2', 'answer']])
    expect(live.every(item => item.live && !item.completed)).toBe(true)
    const doneRows = [...rows, result()]
    const done = focused(doneRows)
    expect(done.map(item => item.id)).toEqual(live.map(item => item.id))
    expect(done.map(item => item.rows.map(row => row.id))).toEqual([['update'], ['t', 'continued'], ['t2']])
    expect(done.every(item => !item.live && item.completed && item.answering && item.durationMs === null)).toBe(true)
    expect(derive(doneRows).flatMap(rowsOf)).toEqual(doneRows)
    // Calls without divider positions still use the unsplit cached layout.
    expect(groups(doneRows)).toHaveLength(1)
    expect(groups(doneRows)[0]!.durationMs).toBe(1234)
    const replay = [...rows.slice(0, -1), { ...text('answer'), replayEndTurn: true as const }]
    expect(focused(replay).every(item => item.completed)).toBe(true)
    for (const end of [result(true), { ...base('stop'), kind: 'turn-stopped' } as NestedTranscriptRow]) {
      expect(focused([...rows, end]).every(item => !item.completed)).toBe(true)
    }
    expect(focused([...rows.slice(0, -1), { ...text('answer'), phase: 'commentary' as const }, result()])
      .every(item => !item.completed)).toBe(true)
  })
  test('computer steps are counted as computer steps', () => {
    const summary = summarizeFocusedWork([tool('c1', 'computer'), tool('c2', 'computer')])
    expect(summary.summary).toBe('used 2 computer steps')
    expect(summary.compact).toBe('computer 2')
  })
  test('other actions use human-readable labels and parallel pending label uses first call', () => {
    const summary = summarizeFocusedWork(['agent', 'agent-control', 'web', 'mcp', 'skill', 'imagegen', 'other'].map((family, i) => tool(`${i}`, family as ToolFamily)))
    expect(summary.summary).toBe('delegated 1 task, 1 agent message, 1 web request, 1 MCP call, 1 skill, 1 image, 1 other call')
    // The head's compact form keeps one short entry per category.
    expect(summary.compact).toBe('delegated 1 · message 1 · web 1 · MCP 1 · skill 1 · image 1 · other 1')
    const first = tool('first', 'bash'), second = tool('second')
    if (first.kind !== 'tool-use' || second.kind !== 'tool-use') throw Error('tool')
    first.status = second.status = 'pending'
    expect(summarizeFocusedWork([first, second]).activeCall).toEqual({ toolUseId: 'first', target: 'bun test' })
  })
  test('segments preserve reasoning and nested agent work without duplicated counts', () => {
    const agent = tool('agent', 'agent')
    agent.children.push(tool('child'))
    const thinking: NestedTranscriptRow = { ...base('think'), kind: 'thinking', content: 'consider' }
    const rows = [text('update'), thinking, agent, { ...thinking, id: 'empty', content: '' }, tool(), text('next'), tool('last')]
    const segments = deriveFocusedSegments(rows)
    expect(segments.map(x => x.kind)).toEqual(['update', 'reasoning', 'stretch', 'update', 'stretch'])
    expect(segments.flatMap(x => x.rows)).toEqual(rows)
    expect(segments[2]!.toolCalls).toBe(2)
    expect(segments[2]!.otherFamilies.agent).toBe(1)
    expect(deriveFocusedSegments(rows)).toBe(segments)
    expect(deriveFocusedSegments([...rows])[1]!.id).toBe(segments[1]!.id)
  })
  test('multi-file diffs count each patch once, unique paths, searches, commands and errors', () => {
    const diff = (filePath: string): ToolDiffProjection => ({ filePath, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new', ' unchanged'] }] })
    const edit = tool('edit', 'edit')
    if (edit.kind !== 'tool-use') throw Error('tool')
    edit.result = { isError: true, content: 'failed', diff: diff('/a'), fileDiffs: [diff('/a'), diff('/b')] }
    const summary = summarizeFocusedWork([tool(), tool('read2'), edit, tool('bash', 'bash'), tool('grep', 'grep')])
    expect(summary.readPaths).toEqual(['/a'])
    expect(summary.editedPaths).toEqual(['/a', '/b'])
    expect(summary.additions).toBe(2)
    expect(summary.deletions).toBe(2)
    expect(summary.hasErrors).toBe(true)
    expect(summary.summary).toContain('edited 2 files')
    expect(summary.searchedPatterns).toEqual(['needle'])
    expect(summary.commands).toBe(1)
    edit.status = 'pending'
    expect(summarizeFocusedWork([edit]).activeCall).toEqual({ toolUseId: 'edit', target: '2 files' })
  })
  test('identity cache respects live state and never mutates frozen input', () => {
    const rows = Object.freeze([user(), text('update'), tool(), text('answer'), result()].map(row => Object.freeze(row)))
    const before = JSON.stringify(rows)
    expect(deriveFocusedTranscript(rows, false)).toBe(deriveFocusedTranscript(rows, false))
    expect(deriveFocusedTranscript(rows, false)).not.toBe(deriveFocusedTranscript(rows, true))
    expect(JSON.stringify(rows)).toBe(before)
  })
  test('non-core families are nouns and only a leading noun takes its old verb', () => {
    const named = (id: string, toolName: string, family: ToolFamily, input: Record<string, unknown> = {}): NestedTranscriptRow =>
      ({ ...(tool(id, family) as Extract<NestedTranscriptRow, { kind: 'tool-use' }>), toolName, input })
    const mixed = summarizeFocusedWork([tool('r1'), { ...tool('r2'), input: { file_path: '/b' } } as NestedTranscriptRow,
      named('web', 'WebSearch', 'web'), named('search', 'ToolSearch', 'other'), named('peers', 'ListPeers', 'other'),
      named('mcp', 'mcp__cua-driver__click', 'mcp'), named('skill', 'Skill', 'skill'), named('say', 'SendMessage', 'agent-control'),
      named('wait', 'TaskOutput', 'other')])
    expect(mixed.summary).toBe('read 2 files, 1 agent message, 1 web request, 1 MCP call, 1 skill, 3 other calls')
    expect(mixed.compact).toBe('read 2 · message 1 · web 1 · MCP 1 · skill 1 · other 3')
    const lone = (toolName: string, family: ToolFamily, n = 1) =>
      summarizeFocusedWork(Array.from({ length: n }, (_, i) => named(`${toolName}${i}`, toolName, family)))
    expect(lone('mcp__a__b', 'mcp', 2).summary).toBe('made 2 MCP calls')
    expect(lone('mcp__codex-computer-use__js', 'computer').summary).toBe('used 1 computer step')
    expect(lone('WebFetch', 'web').summary).toBe('made 1 web request')
    expect(lone('Skill', 'skill').summary).toBe('used 1 skill')
    expect(lone('GenerateImage', 'imagegen').summary).toBe('requested 1 image')
    expect(lone('LSP', 'lsp').summary).toBe('made 1 code intelligence request')
    expect(lone('SendMessage', 'agent-control').summary).toBe('sent 1 agent message')
    expect(lone('AskUserQuestion', 'other').summary).toBe('asked 1 question')
    expect(lone('AskUserQuestion', 'other').compact).toBe('question 1')
    expect(lone('Mystery', 'other').summary).toBe('made 1 other call')
    expect(lone('NotebookEdit', 'notebook').summary).toBe('edited 1 notebook')
    expect(lone('NotebookEdit', 'notebook').compact).toBe('notebook 1')
    const ask = summarizeFocusedWork([named('q', 'AskUserQuestion', 'other'), named('o', 'Mystery', 'other'), tool('bash', 'bash')])
    expect(ask.summary).toBe('ran 1 command, 1 question, 1 other call')
  })
  test('cancelled calls count as stopped and refused calls as blocked, neither as errors', () => {
    const cancelled = { ...tool('c', 'bash'), status: 'cancelled', result: { isError: true, isCancelled: true, content: '', diff: null } } as NestedTranscriptRow
    const blocked = { ...tool('b', 'bash'), status: 'error', result: { isError: true, content: '', diff: null },
      autoModeReview: { type: 'tool.review', toolUseId: 'b', attemptId: 'a', startedAt: 0, outcome: 'blocked' } } as NestedTranscriptRow
    const failed = { ...tool('f', 'grep'), status: 'error' } as NestedTranscriptRow
    const stopped = summarizeFocusedWork([cancelled])
    expect(stopped).toMatchObject({ stoppedCount: 1, blockedCount: 0, errorCount: 0, hasErrors: false, toolCalls: 0, commands: 0 })
    const refused = summarizeFocusedWork([blocked])
    expect(refused).toMatchObject({ stoppedCount: 0, blockedCount: 1, errorCount: 0, hasErrors: false, toolCalls: 0, commands: 0 })
    expect(refused.summary).toBe('blocked 1 call')
    expect(refused.compact).toBe('')
    expect(summarizeFocusedWork([blocked, { ...blocked, id: 'b2', toolUseId: 'b2' } as NestedTranscriptRow]).summary).toBe('blocked 2 calls')
    const mixed = summarizeFocusedWork([blocked, failed, tool('ok', 'bash')])
    expect(mixed).toMatchObject({ blockedCount: 1, errorCount: 1, commands: 1, toolCalls: 2, summary: 'ran 1 command' })
  })
  test('direct Bash counts a shell exit but excludes validation and pending calls', () => {
    const failed = (id: string, content: string) => ({ ...tool(id, 'bash'), status: 'error',
      result: { isError: true, content, diff: null } }) as NestedTranscriptRow
    const pending = { ...tool('queued', 'bash'), status: 'pending' } as NestedTranscriptRow
    expect(summarizeFocusedWork([failed('shell', 'Exit code 1\nTests failed'), failed('validation', 'Invalid argument'), pending]))
      .toMatchObject({ commands: 1, toolCalls: 1, errorCount: 2 })
  })
  test('a Script denial and a queued covering-refusal receipt have separate counts', () => {
    const fence = 'This Script did not receive a covering approval. Author a new Script after resolving the refusal.'
    const reason = 'The action exceeds the approved scope.'
    const denied: CodeModeCall = { toolUseId: 'denied', name: 'Bash', input: { command: 'echo first' }, line: 2,
      status: 'failed', error: `Denied by Auto Mode. ${reason}`, result: { content: reason, isError: true, permission: 'denied' } }
    const held: CodeModeCall = { toolUseId: 'held', name: 'Bash', input: { command: 'echo queued' }, line: 2, status: 'blocked', error: fence }
    const child: NestedToolUseRow = {
      ...base('denied'), kind: 'tool-use', toolUseId: denied.toolUseId, toolName: 'Bash', toolFamily: 'bash',
      input: {}, status: 'error', result: { isError: true, content: reason, diff: null }, agentCompletion: null,
      parentToolUseId: 'script', codeMode: { cellId: 'script', generation: 'g' },
      autoModeReview: { type: 'tool.review', toolUseId: denied.toolUseId, attemptId: 'attempt', outcome: 'blocked',
        startedAt: 1000, completedAt: 3000, reason },
    }
    const script = (calls: CodeModeCall[], children = [child]): NestedToolUseRow => {
      const codeMode: CodeModeEnvelope = { kind: 'code-mode', cellId: 'script', generation: 'g', description: 'Check files',
        code: '// Commands\nawait Bash()', status: 'blocked', output: '', changedFiles: [], calls, error: fence }
      return { ...base('script'), kind: 'tool-use', toolName: 'REPL', toolFamily: 'other', toolUseId: 'script',
        input: {}, status: 'error', agentCompletion: null, children, result: { content: '', isError: true, diff: null, codeMode } }
    }
    const actual = script([denied, held])
    const denial = { blockedCount: 1, errorCount: 0, hasErrors: false, scriptAutoDenied: true, commands: 0, toolCalls: 0 }
    expect(summarizeFocusedWork([actual])).toMatchObject({ ...denial, notRunCount: 1 })
    expect(summarizeFocusedWork([script([denied])])).toMatchObject({ ...denial, notRunCount: 0 })
    expect(summarizeFocusedWork([script([denied, held], [])])).toMatchObject({ ...denial, notRunCount: 1 })
    expect(summarizeFocusedWork([script([held], [])])).toMatchObject({ blockedCount: 1, errorCount: 0, notRunCount: 1, scriptAutoDenied: false })
    expect(codeModeSteps({ parent: actual, calls: [denied, held], lineCount: 2, cwd: null, generation: 'g' }).steps
      .map(step => step.members.map(member => [member.status, member.line]))).toEqual([[['blocked', 2]], [['not-run', 2]]])

    for (const other of [
      { ...held, status: 'failed' },
      { ...held, status: 'skipped' },
      { ...held, error: `${fence} Additional guidance.` },
      { ...held, result: { content: fence, isError: true } },
    ]) {
      expect(summarizeFocusedWork([script([denied, other])]).notRunCount).toBe(0)
    }
    expect(summarizeFocusedWork([script([denied, { ...held, status: 'failed', error: 'Command exited 1' }])]))
      .toMatchObject({ blockedCount: 1, errorCount: 1, hasErrors: true, notRunCount: 0 })
  })

  test('Script activity counts executed failures without claiming unstarted or refused work', () => {
    const calls: CodeModeCall[] = [
      { toolUseId: 'exit', name: 'Bash', input: {}, started: true, status: 'failed' },
      { toolUseId: 'legacy-exit', name: 'Bash', input: {}, status: 'failed', result: { isError: true, content: 'Exit code 1\nDiagnostic' } },
      { toolUseId: 'validation', name: 'Bash', input: {}, started: false, status: 'failed', result: { isError: true, content: 'Exit code 1' } },
      { toolUseId: 'refused', name: 'Bash', input: {}, status: 'failed', result: { isError: true, permission: 'denied', content: 'Exit code 1' } },
      { toolUseId: 'queued', name: 'Bash', input: {}, started: false, status: 'running' },
      { toolUseId: 'read', name: 'Read', input: { file_path: '/missing' }, started: true, status: 'failed' },
    ]
    const codeMode: CodeModeEnvelope = { kind: 'code-mode', cellId: 'script', generation: 'g', description: 'Run checks',
      code: '', status: 'completed', output: '', changedFiles: [], calls }
    const script: NestedToolUseRow = { ...base('script'), kind: 'tool-use', toolName: 'REPL', toolFamily: 'other',
      toolUseId: 'script', input: {}, status: 'success', agentCompletion: null, result: { content: '', isError: false, diff: null, codeMode } }
    expect(summarizeFocusedWork([script])).toMatchObject({ summary: 'ran 2 commands', commands: 2, toolCalls: 3, readPaths: [] })
  })
  test('a failed background agent launch is an error even though the launch succeeded', () => {
    const agent = (completion: string | null) => ({ ...tool('agent', 'agent'), toolName: 'Agent', input: { description: 'd', run_in_background: true },
      agentCompletion: completion === null ? null : { status: completion, summary: null, result: null, usage: null } }) as NestedTranscriptRow
    expect(summarizeFocusedWork([agent('failed')])).toMatchObject({ errorCount: 1, hasErrors: true })
    expect(summarizeFocusedWork([agent('completed')]).hasErrors).toBe(false)
    expect(summarizeFocusedWork([agent(null)]).hasErrors).toBe(false)
  })
  test('patch headers name the files of a patch that left no diffs', () => {
    const patch = (...paths: string[]) => ({ input: ['*** Begin Patch', ...paths.map(path => `*** Update File: ${path}`), '*** End Patch'].join('\n') })
    const make = (input: Record<string, unknown>, status: 'success' | 'error', result: unknown = null) =>
      ({ ...tool('p', 'edit'), toolName: 'apply_patch', input, status, result }) as NestedTranscriptRow
    const failed = summarizeFocusedWork([make(patch('/a'), 'error', { isError: true, content: 'bad', diff: null })])
    expect(failed).toMatchObject({ editedPaths: ['/a'], errorCount: 1, summary: 'tried to edit 1 file', compact: '' })
    expect(summarizeFocusedWork([make(patch('/a', '/b'), 'error', { isError: true, content: 'bad', diff: null })]).editedPaths).toEqual(['/a', '/b'])
    const diff = (filePath: string) => ({ filePath, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-o', '+n'] }] })
    const done = make(patch('a.ts', 'b.ts'), 'success', { isError: false, content: '', diff: diff('/r/a.ts'), fileDiffs: [diff('/r/a.ts'), diff('/r/b.ts')] })
    expect(summarizeFocusedWork([done]).editedPaths).toEqual(['/r/a.ts', '/r/b.ts'])
    expect(summarizeFocusedWork([make(patch('/a'), 'success', { isError: false, content: '', diff: diff('/a') })]).editedPaths).toEqual(['/a'])

    // A relative header and an absolute diff are one file: a failed try then a retry, and a delete with no diff lines.
    const retry = make(patch('app/x.ts'), 'success', { isError: false, content: '', diff: diff('/r/app/x.ts') })
    expect(summarizeFocusedWork([make(patch('app/x.ts'), 'error', { isError: true, content: 'bad', diff: null }), retry]).editedPaths).toEqual(['/r/app/x.ts'])
    const removed = make({ input: '*** Begin Patch\n*** Delete File: app/old.ts\n*** End Patch' }, 'success', { isError: false, content: '', diff: null, fileDiffs: [{ filePath: '/r/app/old.ts', hunks: [] }] })
    expect(summarizeFocusedWork([removed]).editedPaths).toEqual(['/r/app/old.ts'])
  })

  test('Script change totals use the final Write and require evidence for each mutation', () => {
    const path = '/repo/new.ts'
    const content = `File created successfully at: ${path}`
    const write: NestedToolUseRow = {
      ...base('write'), kind: 'tool-use', toolName: 'Write', toolFamily: 'write', toolUseId: 'write',
      input: { file_path: path, content: 'submitted\n' }, parentToolUseId: 'script',
      codeMode: { cellId: 'script', generation: 'g' }, status: 'success', agentCompletion: null,
      result: { content, isError: false, diff: null },
    }
    const final: CodeModeCall = {
      toolUseId: 'write', name: 'Write', status: 'completed', input: { file_path: path, content: 'one\ntwo\nthree\n' },
      result: { content, isError: false },
    }
    const summary = (calls: CodeModeCall[], children = [write]) => {
      const codeMode: CodeModeEnvelope = {
        kind: 'code-mode', cellId: 'script', generation: 'g', description: 'Create', code: 'write()', status: 'completed',
        output: '', changedFiles: [{ path }], calls,
      }
      return summarizeFocusedWork([{
        ...base('script'), kind: 'tool-use', toolName: 'REPL', toolFamily: 'other', toolUseId: 'script',
        input: {}, status: 'success', agentCompletion: null, children, result: { content: '', isError: false, diff: null, codeMode },
      }])
    }
    expect(summary([final]).additions).toBe(3)
    expect(summary([final], []).additions).toBe(3)
    expect(summary([{ ...final, input: {}, inputOmission: { bytes: 70000 } }]).additions).toBe(0)
    expect(summary([final, { toolUseId: 'missing', name: 'Edit', status: 'completed', input: { file_path: path } }]).additions).toBe(0)
  })
  test('question states stay in their original step rather than becoming deliverables', () => {
    const questions = [{ question: 'Which port?', header: 'Port', options: [{ label: '1', description: 'a' }, { label: '2', description: 'b' }], multiSelect: false }]
    const ask = (status: 'pending' | 'success' | 'error', askUserQuestion?: unknown) =>
      ({ ...tool('q', 'other'), toolName: 'AskUserQuestion', input: { questions }, status,
        result: status === 'pending' ? null : { isError: false, content: '', diff: null, ...(askUserQuestion ? { askUserQuestion } : {}) } }) as NestedTranscriptRow
    expect(isFocusedDeliverable(ask('success', { answers: { 'Which port?': '2' }, notesByQuestion: {} }))).toBe(false)
    expect(isFocusedDeliverable(ask('success'))).toBe(false)
    expect(isFocusedDeliverable(ask('success', { answers: {}, notesByQuestion: {}, shown: true }))).toBe(false)
    expect(isFocusedDeliverable(ask('pending'))).toBe(false)
    expect(isFocusedDeliverable(ask('error'))).toBe(false)
    expect(isFocusedDeliverable(tool('t'))).toBe(false)
  })
  test('a settled single call is named by its line', () => {
    const ctx = { cwd: '/repo', tasks: null, turnRows: [] }
    const read = { ...tool('r'), input: { file_path: '/repo/app/a.ts' } } as NestedTranscriptRow
    const named = focusedNamedCall([read], ctx)
    expect(named).toMatchObject({ toolUseId: 'r', line: { verb: 'Read', target: 'app/a.ts' } })
    expect(focusedNamedCall([{ ...read, status: 'pending' } as NestedTranscriptRow], ctx)).toBeNull()
    expect(focusedNamedCall([read, tool('t2')], ctx)).toBeNull()
  })
})
