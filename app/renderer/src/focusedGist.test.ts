import { expect, test } from 'bun:test'
import { focusedGist } from './focusedGist.js'
import { deriveFocusedTranscript, separateFinishedScripts, summarizeFocusedWork, type FocusedTurnItem } from './focusedTranscriptLayout.js'
import { deriveToolFamily, type NestedToolUseRow, type NestedTranscriptRow } from './transcriptProjector.js'

let sequence = 0
function row(toolName: string, input: Record<string, unknown>, options: { status?: NestedToolUseRow['status']; output?: string; extra?: object } = {}): NestedToolUseRow {
  const id = `row-${sequence++}`, status = options.status ?? 'success'
  return { id, sessionId: 'gist', messageId: id, frameId: id, blockIndex: 0, parentToolUseId: null, children: [], kind: 'tool-use', toolUseId: id,
    toolName, toolFamily: deriveToolFamily(toolName), input, status, agentCompletion: null,
    result: { content: options.output ?? 'ok', isError: status === 'error', diff: null }, ...options.extra } as unknown as NestedToolUseRow
}
const bash = (command: string, options?: Parameters<typeof row>[2]) => row('Bash', { command }, options)
const edit = (path: string, lines: string[], status?: NestedToolUseRow['status']) => row('Edit', { file_path: path }, { status, extra: status === 'error' ? {} : {
  result: { content: 'ok', isError: false, diff: { filePath: path, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }] } } } })
const words = (...rows: NestedTranscriptRow[]) => focusedGist(rows, summarizeFocusedWork(rows)).map(item => item.text)

test('the outcomes of a turn are named in the order the work happens', () => {
  expect(words(bash('git status'), edit('/repo/a.ts', ['+a']), edit('/repo/b.ts', ['+a']), bash('bun test a'), bash('git add a && git commit -m "x"')))
    .toEqual(['Edited 2 files', 'Ran tests', 'Committed'])
  expect(words(bash('gh pr create --title x'), bash('gh pr merge 4 --squash'))).toEqual(['Opened and merged a PR'])
  expect(words(bash('url="$(gh pr create --fill)"; echo $url'))).toEqual(['Opened a PR'])
  expect(words(bash('git commit -m x && git push'))).toEqual(['Committed and pushed'])
})

test('a command that failed, was scheduled, or only mentions an outcome does not claim it', () => {
  for (const command of ['git commit --dry-run', 'gh pr merge 4 --auto', 'gh pr create --help', 'echo "git commit"', 'rg "git commit" src', "git log --grep='gh pr create'", 'git commit-tree abc'])
    expect(words(bash(command)).join()).not.toMatch(/Committed|Opened|Merged/)
  expect(words(bash('git commit -m x', { status: 'error', output: 'Exit code 1\nhook failed' })).join()).not.toContain('Committed')
  expect(words(bash('git commit -m x; true', { output: 'nothing to commit, working tree clean' })).join()).not.toContain('Committed')
  expect(words(edit('/repo/a.ts', [], 'error')).join()).not.toContain('Edited')
  expect(words(row('Read', { file_path: '/repo/none.ts' }, { status: 'error' }))).toEqual(['Worked'])
})

test('a turn of plain work says what kind it was, and at most three phrases are kept', () => {
  expect(words(row('Read', { file_path: '/repo/a.ts' }), row('Read', { file_path: '/repo/b.ts' }))).toEqual(['Read 2 files'])
  expect(words(row('Read', { file_path: '/repo/a.ts' }), row('Grep', { pattern: 'x' }))).toEqual(['Read and searched'])
  expect(words(bash('make all'))).toEqual(['Ran a command'])
  expect(words({ ...row('Bash', {}), kind: 'thinking', reasoningKind: 'summary', content: 'Hm' } as unknown as NestedTranscriptRow)).toEqual(['Thought'])
  expect(words(row('Skill', { skill: 'eli5' }), edit('/repo/a.ts', ['+a']), bash('bun test a'), bash('git commit -m x'), row('WebFetch', { url: 'https://bun.sh' })))
    .toEqual(['Edited a file', 'Ran tests', 'Committed'])
})

test('several workers are counted and a single one is named', () => {
  const agent = (name: string) => row('Agent', { description: 'Look', prompt: 'x' }, { extra: { result: { content: 'ok', isError: false, diff: null, agentName: name, agentId: name } } })
  expect(words(agent('Hopper'))).toEqual(['Asked Hopper'])
  expect(words(agent('Hopper'), agent('Knuth'))).toEqual(['Asked 2 agents'])
})

test('changed files sum each file and leave out attempts that failed', () => {
  const summary = summarizeFocusedWork([edit('/repo/a.ts', ['+a', '-b']), edit('/repo/a.ts', ['+c']), edit('/repo/b.ts', [], 'error')])
  expect(summary.changedFiles.map(({ path, additions, deletions }) => [path, additions, deletions])).toEqual([['/repo/a.ts', 2, 1]])
  expect([summary.additions, summary.deletions]).toEqual([2, 1])
})

test('a finished stretch gives each Script its own line and keeps plain calls together', () => {
  const script = (title: string) => row('REPL', { title, code: '1' })
  const rows = [bash('ls'), bash('pwd'), script('One'), script('Two'), bash('ls')]
  const turn = deriveFocusedTranscript(rows, false).find((item): item is FocusedTurnItem => item.kind === 'focused-turn')!
  const stretch = turn.segments.find(segment => segment.kind === 'stretch')!
  const split = separateFinishedScripts(stretch)
  expect(split.map(segment => segment.rows.length)).toEqual([2, 1, 1, 1])
  // The first part keeps the live step's identity, so an opened step stays open.
  expect(split[0]!.id).toBe(stretch.id)
  expect(separateFinishedScripts(stretch)).toBe(split)
})
