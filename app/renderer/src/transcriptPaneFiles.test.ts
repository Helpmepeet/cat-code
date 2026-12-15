import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PROTOCOL_VERSION } from '../../shared/protocol.js'
import type { NestedTranscriptRow, NestedToolUseRow } from './transcriptProjector.js'
import { createTranscriptState, projectServerFrame, selectNestedTranscriptRows, selectTranscriptRows } from './transcriptProjector.js'
import { latestPaneFileCards, newestPaneFilePath, paneFileIndex, sameFileCards } from './transcriptPaneFiles.js'
import { transcriptFileScopes } from './transcriptFileScope.js'
import { mergeMountedMarkdownLeaves, planMarkdownLeaves, renderMarkdownTree } from './markdownRenderPlan.js'

test('rebuilt file cards with the same contents count as unchanged', () => {
  const cards = new Map([['/a.html', 'one'], ['/b.md', 'two']])
  expect(sameFileCards(cards, new Map(cards))).toBe(true)
  expect(sameFileCards(cards, new Map([['/a.html', 'one'], ['/b.md', 'three']]))).toBe(false)
  expect(sameFileCards(cards, new Map([['/a.html', 'one']]))).toBe(false)
})

function prose(id: string, content: string): Extract<NestedTranscriptRow, { kind: 'assistant-text' }> {
  return { id, sessionId: 's', frameId: id, messageId: id, blockIndex: 0, parentToolUseId: null,
    kind: 'assistant-text', role: 'assistant', content, children: [] }
}
function edit(id: string, path: string): NestedToolUseRow {
  return { id, sessionId: 's', frameId: id, messageId: id, blockIndex: 0, parentToolUseId: null,
    kind: 'tool-use', toolUseId: id, toolName: 'Edit', toolFamily: 'edit', input: { file_path: path },
    status: 'pending', agentCompletion: null, result: null, children: [] }
}

test('reopen discovery follows rendered reply forms and ignores fenced code and outside links', () => {
  for (const content of ['[Report](notes.MD:12)', 'See notes.MD:12', '`notes.MD:12`', '[Report][n]\n\n[n]: notes.MD:12']) {
    expect(newestPaneFilePath([prose('reply', content)])).toBe('notes.MD:12')
  }
  expect(newestPaneFilePath([prose('reply', 'See ./first.html\n\n```\nignore.md\n```\n\n[Outside](https://example.com/later.md)')])).toBe('./first.html')
  expect(newestPaneFilePath([prose('reply', '`script.ts` [Outside](https://example.com)')])).toBeNull()
  expect(newestPaneFilePath([prose('reply', 'http://[::1]:4000/server-only.md [Server](http://localhost:4000/not-a-file.md) `http://localhost:4000/code-only.md`')])).toBeNull()
  const read = { ...edit('read', '/repo/latest.svg:8'), toolName: 'Read', toolFamily: 'read' as const }
  expect(newestPaneFilePath([prose('reply', 'older.html'), read])).toBe('/repo/latest.svg:8')
  const image = { ...edit('image', 'unused.ts'), toolName: 'GenerateImage', toolFamily: 'imagegen' as const, result: { content: '', isError: false, diff: null, generatedImage: { filePath: '/generated/latest.png', model: 'image', size: '1x1', outputFormat: 'png' as const, bytes: 1 } } }
  expect(newestPaneFilePath([read, image])).toBe('/generated/latest.png')
})

test('newest cards and reopen candidates use original arrival order across nested worker rows', () => {
  const late = edit('late-worker', '/repo/report.md')
  const early = edit('early-parent', 'report.md')
  const worker = { ...edit('agent', 'ignored.ts'), toolName: 'Agent', toolFamily: 'agent' as const,
    children: [late, prose('worker-reply', '`worker-last.svg`')] }
  const rows = [worker, early, prose('parent-reply', '`parent.html`')]
  const arrival = ['agent', 'early-parent', 'parent-reply', 'late-worker', 'worker-reply']
  expect(latestPaneFileCards(rows, '/repo', arrival).get('/repo/report.md')).toBe('late-worker')
  expect(newestPaneFilePath(rows, arrival)).toBe('worker-last.svg')
  const aliases = latestPaneFileCards([edit('old-alias', '/repo/./report.md:12'), edit('new-alias', '/repo/nested/../report.md')], '/repo')
  expect([...aliases]).toEqual([['/repo/report.md', 'new-alias']])
})

test('card ranking keeps hidden and inserted tool rows, with unranked cards in tree order', () => {
  const unranked = edit('unranked', 'common.md')
  const first = edit('first', 'first.md')
  const hidden = { ...edit('hidden', 'common.md'), isHidden: true as const }
  const parent = { ...edit('script', 'ignored.ts'), toolFamily: 'other' as const, children: [hidden] }
  const last = { ...edit('last', 'common.md'), result: {
    content: '', isError: false, diff: null, fileDiffs: [{ filePath: 'second.md', hunks: [] }],
  } }
  const rows = [unranked, parent, first, last]
  expect([...latestPaneFileCards(rows, '/repo', ['script', 'first', 'last', 'hidden'])]).toEqual([
    ['/repo/common.md', 'hidden'], ['/repo/first.md', 'first'], ['/repo/second.md', 'last'],
  ])
  const inserted = edit('inserted', 'history.md')
  expect([...latestPaneFileCards([inserted, ...rows], '/repo', ['inserted', 'script', 'first', 'last', 'hidden'])]).toEqual([
    ['/repo/common.md', 'hidden'], ['/repo/history.md', 'inserted'], ['/repo/first.md', 'first'], ['/repo/second.md', 'last'],
  ])
})

test('stored arrival order agrees with projected order for Script and truncated worker history', () => {
  const state = projectServerFrame(createTranscriptState(), { kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 's',
    engineSessionId: 'engine', payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] } })
  const script = { ...edit('script', 'ignored.ts'), toolName: 'REPL', toolFamily: 'other' as const }
  const orphan = { ...edit('orphan', 'worker.md'), parentToolUseId: 'missing-agent', agentCwd: '/worker' }
  const parent = edit('parent', 'main.md')
  const child = { ...edit('script-child', 'main.md'), codeMode: { cellId: script.id, generation: '1' } }
  const hidden = { ...orphan, id: 'hidden', frameId: 'hidden', toolUseId: 'hidden' }
  const session = state.sessions.s!
  session.rows = [script, orphan, parent, child, hidden]
  session.historyTruncated = true
  session.hiddenFrameIds = { hidden: true }

  const rows = selectNestedTranscriptRows(state, 's', true)
  expect(rows.map(row => row.kind)).toEqual(['history-boundary', 'tool-use', 'orphaned-agent', 'tool-use'])
  expect(rows[1]?.children[0]?.id).toBe(child.id)
  expect(rows[2]?.children[1]?.isHidden).toBe(true)
  const scopes = transcriptFileScopes(rows)
  const rawOrder = session.rows.map(row => row.id)
  const projectedOrder = selectTranscriptRows(state, 's', true).map(row => row.id)
  const latest = [...latestPaneFileCards(rows, '/repo', rawOrder, scopes)]
  expect(latest).toEqual([...latestPaneFileCards(rows, '/repo', projectedOrder, scopes)])
  expect(latest).toEqual([['/worker/worker.md', 'hidden'], ['/repo/main.md', 'script-child']])
})

test('reopen candidates resolve relative paths using persisted move boundaries', () => {
  const rows = [prose('boundary', 'Moving'), prose('reply', '`docs/report.html`')]
  const transition = { id: 'move', afterFrameId: 'boundary', cwd: '/repo', binding: { kind: 'project' as const } }
  expect(newestPaneFilePath(rows, undefined, [transition])).toBe('/repo/docs/report.html')
  expect(newestPaneFilePath(rows, undefined, [{ ...transition, afterFrameId: 'not-loaded' }])).toBe('docs/report.html')
})

test('worker previews and newest-file discovery retain their recorded run folder', () => {
  const child = { ...edit('child', 'report.html'), parentToolUseId: 'agent', agentCwd: '/old' }
  const parent = { ...edit('agent', 'ignored.ts'), toolFamily: 'agent' as const, children: [child] }
  const rows = [parent, edit('current', 'report.html')]
  const transition = { id: 'move', afterFrameId: null, cwd: '/new', binding: { kind: 'project' as const } }
  const scopes = transcriptFileScopes(rows, [transition])
  expect([...latestPaneFileCards(rows, '/new', undefined, scopes)]).toEqual([
    ['/old/report.html', 'child'], ['/new/report.html', 'current'],
  ])
  expect(newestPaneFilePath([parent], undefined, [transition])).toBe('/old/report.html')
  expect(newestPaneFilePath([prose('reply', '`file:///repo/report%2520final.html`')])).toBe('/repo/report%20final.html')
})

test('safe filename source locations survive Markdown URL normalization while executable schemes stay inert', () => {
  const source = '[Notes](notes.md:12:3) [JS](javascript:12) [JS file](javascript:evil.md:12) [Data](data:text/html,bad)'
  const leaves = planMarkdownLeaves('paths', source)
  const html = mergeMountedMarkdownLeaves(leaves, 0, leaves.length)
    .map(leaf => renderToStaticMarkup(renderMarkdownTree(leaf.tree))).join('')
  expect(html).toContain('href="./notes.md:12:3"')
  expect(html).not.toContain('href="javascript:')
  expect(html).not.toContain('href="data:')
  expect(html.match(/href=""/g)).toHaveLength(3)
})


test('shortcut prefers a rendered report and never volunteers a merely mentioned text file', () => {
  expect(newestPaneFilePath([prose('report', '`report.md`'), edit('source', 'src/new.ts'), prose('mention', '`src/cited.ts`')])).toBe('report.md')
  expect(newestPaneFilePath([edit('source', 'src/new.ts'), prose('mention', '`src/cited.ts`')])).toBe('src/new.ts')
  expect(newestPaneFilePath([prose('weak', 'Node.js README.md report.md')])).toBeNull()
  expect(newestPaneFilePath([{ ...prose('live', '`report.md`'), isStreaming: true }])).toBeNull()
})

test('file index ranks opened and changed files, scopes workers, and admits only confirmed weak names', () => {
  const rows = [
    edit('change', '/repo/src/file.ts'),
    prose('reply', '`src/file.ts` README.md Node.js object.property `output/archive.zip`'),
    { ...edit('read', '/repo/internal/config.json'), toolFamily: 'read' as const },
    { ...edit('worker', 'src/file.ts'), agentCwd: '/worker' },
    { ...prose('stream', '`future.md`'), isStreaming: true as const },
  ]
  const opened = new Map([['/private/tmp/plan.md', { path: '/private/tmp/plan.md', scroll: { x: 0, y: 12 }, aliases: ['/private/tmp/plan.md', '/tmp/plan.md'] }]])
  rows.push(prose('alias', '`/tmp/plan.md`'))
  const index = paneFileIndex({ rows, cwd: '/repo', opened, available: path => path === '/repo/README.md' ? true : undefined })
  expect(index.map(entry => [entry.key, entry.group])).toEqual([
    ['/private/tmp/plan.md', 'Opened'], ['/worker/src/file.ts', 'Changed'], ['/repo/src/file.ts', 'Changed'],
    ['/repo/output/archive.zip', 'Mentioned'], ['/repo/README.md', 'Mentioned'], ['/repo/internal/config.json', 'Read'],
  ])
  expect(index.find(entry => entry.filename === 'archive.zip')?.external).toBe(true)
  expect(index.find(entry => entry.filename === 'config.json')?.searchOnly).toBe(true)
  const missing = paneFileIndex({ rows: [prose('reply', '`missing.md`')], cwd: '/repo', available: () => false })
  expect(missing).toEqual([])
})
