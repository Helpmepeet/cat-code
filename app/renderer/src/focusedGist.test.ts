import { expect, test } from 'bun:test'
import { focusedGist } from './focusedGist.js'
import { deriveFocusedTranscript, focusedStepId, separateSteps, summarizeFocusedWork, type FocusedTurnItem } from './focusedTranscriptLayout.js'
import { netChangedFiles } from './stepTimeline.js'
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

test('text the shell never runs, a refused push and a command still running claim nothing', () => {
  for (const command of ["cat > notes.md <<'EOF'\ngit commit\ngit push\nbun test a\nEOF", 'ls # then git commit && git push && bun test a'])
    expect(words(bash(command)).join()).not.toMatch(/ommitted|ushed|tests/)
  expect(words(bash("git commit -F - <<'EOF'\nExplain why we don't git push\nEOF"))).toEqual(['Committed'])
  expect(words(bash('git push 2>&1 | tail -3', { output: ' ! [rejected] main -> main (fetch first)' }))).toEqual(['Used git'])
  expect(words(bash('git push || true', { output: 'fatal: unable to access' }))).toEqual(['Used git'])
  expect(words(bash('git commit -m x', { output: 'Command running in background with ID: b1' }))).toEqual(['Used git'])
  expect(words(row('Bash', { command: 'git push', run_in_background: true }))).toEqual(['Used git'])
})

test('tests are recognised through node, python and wrappers', () => {
  for (const command of ['node --test a.mjs', 'python3 -m unittest', 'env CI=1 bun test a', 'timeout 600 bun test a', 'CI=1 bun test a'])
    expect(words(bash(command))).toEqual(['Ran tests'])
  expect(words(bash('node test.mjs'))).toEqual(['Ran a command'])
})

test('commands inside a Script count, and refused ones do not', () => {
  const call = (toolUseId: string, command: string, status: string, extra = {}) => ({ toolUseId, name: 'Bash', input: { command }, status, ...extra })
  const script = (...calls: object[]) => {
    const cell = row('REPL', { description: 'Finish', code: '1' })
    return { ...cell, result: { content: '', isError: false, diff: null, codeMode: { kind: 'code-mode', cellId: cell.toolUseId, generation: 'g',
      description: 'Finish', code: '1', status: 'completed', output: '', calls, changedFiles: [] } } } as unknown as NestedToolUseRow
  }
  expect(words(script(call('1', 'bun test a', 'completed'), call('2', 'git commit -m x', 'completed')))).toEqual(['Ran tests', 'Committed'])
  expect(words(script(call('1', 'bun test a', 'completed'), call('2', 'git commit -m x', 'blocked', { error: 'Denied by Auto Mode.' })))).toEqual(['Ran tests'])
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
  // Resuming a worker is still one worker.
  expect(words(agent('Hopper'), agent('Hopper'))).toEqual(['Asked Hopper'])
})


test('scratch files count only when nothing else changed, and one file has one name', () => {
  const paths = (...rows: NestedToolUseRow[]) => netChangedFiles(rows).map(file => file.path)
  expect(paths(edit('/repo/a.ts', ['+a']), edit('/private/tmp/body.md', ['+a']))).toEqual(['/repo/a.ts'])
  expect(paths(edit('/private/tmp/body.md', ['+a']), edit('/tmp/body.md', ['+a']))).toEqual(['/tmp/body.md'])
  expect(paths(edit('/repo/b.ts', [], 'error'))).toEqual([])
})

test('reasoning before the first Script joins it instead of making an empty step', () => {
  const blank = { ...row('Bash', {}), kind: 'redacted-thinking' } as unknown as NestedTranscriptRow
  const rows = [blank, row('REPL', { code: '1' }), row('REPL', { code: '2' })]
  const turn = deriveFocusedTranscript(rows, false).find((item): item is FocusedTurnItem => item.kind === 'focused-turn')!
  expect(turn.segments.flatMap(separateSteps).map(segment => segment.rows.length)).toEqual([2, 1])
})

test('every call is its own step, and agents started together stay one', () => {
  const agent = (id: string) => ({ ...row('Agent', { description: id }), id, toolUseId: id, messageId: 'crew' }) as NestedToolUseRow
  const rows = [bash('ls'), bash('pwd'), row('REPL', { title: 'One', code: '1' }), agent('a'), agent('b'), bash('ls')]
  const turn = deriveFocusedTranscript(rows, false).find((item): item is FocusedTurnItem => item.kind === 'focused-turn')!
  const stretch = turn.segments.find(segment => segment.kind === 'stretch')!
  const split = separateSteps(stretch)
  expect(split.map(segment => segment.rows.length)).toEqual([1, 1, 1, 2, 1])
  // The id comes from the call, so an opened step survives from preparing to settled.
  expect(split[0]!.id).toBe(focusedStepId(rows[0]!.toolUseId))
  expect(separateSteps(stretch)).toBe(split)
  // A growing stretch keeps the steps it already had.
  const grown = deriveFocusedTranscript([...rows, bash('date')], false).find((item): item is FocusedTurnItem => item.kind === 'focused-turn')!
  expect(separateSteps(grown.segments.find(segment => segment.kind === 'stretch')!)[2]).toBe(split[2])
})
