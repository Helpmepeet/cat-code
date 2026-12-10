import { describe, expect, test } from 'bun:test'
import { parseCodeMode, type CodeModeCall } from './codeMode.js'
import { classifyCodeModeCommandIcon as classify, type CodeModeCommandKind } from './codeModeCommandIcon.js'

function call(name: string, input: unknown = {}): CodeModeCall {
  return { toolUseId: name, name, input, status: 'completed' }
}
const shell = (command: string) => call('Bash', { command })

describe('Script command icon classification', () => {
  test('uses effective ledger input and names, not source, descriptions, or results', () => {
    const audit = parseCodeMode({
      kind: 'code-mode', cellId: 'cell', generation: 'generation', status: 'completed',
      code: 'await Write({ file_path: "spec.ts", content: "test" })',
      description: 'Web fetch', output: 'git diff', changedFiles: [],
      calls: [{ ...call('Bash', { command: 'rg icons app/renderer/src' }), result: { content: 'git status' } }],
    })!
    expect(classify(audit.calls)).toEqual({ key: 'search', kinds: ['search'] })
    expect(classify([])).toEqual({ key: 'script', kinds: [] })
  })

  test.each<[string, CodeModeCommandKind]>([
    ['Read', 'read'], ['Grep', 'search'], ['Glob', 'search'], ['ToolSearch', 'search'],
    ['Edit', 'edit'], ['Write', 'edit'], ['NotebookEdit', 'edit'], ['apply_patch', 'edit'], ['Apply_patch', 'edit'],
    ['WebSearch', 'web'], ['WebFetch', 'web'], ['mcp__tracker__find_issue', 'web'], ['mcp__codex-computer-use__js', 'web'],
    ['Skill', 'bash'], ['OtherTool', 'bash'],
  ])('maps the real %s ledger name to %s', (name, kind) => {
    expect(classify([call(name)])).toEqual({ key: kind, kinds: [kind] })
  })

  test.each<[string, CodeModeCommandKind]>([
    ['git status --short', 'git'], ['git add -- file.ts', 'git'], ['gh pr diff 512', 'git'],
    ['GREPCOLOR=1 /opt/homebrew/bin/rg -n "Bash|Edit" src', 'search'], ['fd "*.tsx" app', 'search'],
    ['cat README.md', 'read'], ['sed -n "2,15p" file.ts', 'read'], ['sed -i "s/a/b/" file.ts', 'edit'],
    ['bun run --cwd app test:slow renderer', 'test'], ['npm --prefix app run test', 'test'],
    ['pytest tests', 'test'], ['bun run renderer:build', 'bash'], ['test -f file.ts', 'bash'],
    ['curl https://example.com', 'web'], ['wget https://example.com', 'web'],
  ])('maps %s to the broad %s kind', (command, kind) => {
    expect(classify([shell(command)])).toEqual({ key: kind, kinds: [kind] })
  })

  test('distinguishes pipeline filters, quoted literals, and separate commands', () => {
    expect(classify([shell('cd /repo && rg "a; git status | curl" src | head -n 4')]))
      .toEqual({ key: 'search', kinds: ['search'] })
    expect(classify([shell('echo a\\;git && rg icons src | jq .; head README.md')]))
      .toEqual({ key: 'read+search', kinds: ['search', 'read'] })
    expect(classify([shell('git status | grep deleted || bun test')]))
      .toEqual({ key: 'pipeline', kinds: ['git', 'search', 'test'] })
  })

  test('composes distinct kinds with an order-independent pair key and observation-order kinds', () => {
    expect(classify([call('Write'), call('Edit'), call('NotebookEdit')]))
      .toEqual({ key: 'edit', kinds: ['edit'] })
    expect(classify([call('Read'), call('Grep'), call('Glob'), call('Read')]))
      .toEqual({ key: 'read+search', kinds: ['read', 'search'] })
    expect(classify([call('Glob'), call('Read')]))
      .toEqual({ key: 'read+search', kinds: ['search', 'read'] })
    expect(classify([call('Glob'), call('Read'), call('Edit'), shell('bun test'), shell('git diff')]))
      .toEqual({ key: 'pipeline', kinds: ['search', 'read', 'edit', 'test', 'git'] })
  })

  test('counts pending and failed ledger attempts without inventing kinds from omitted input', () => {
    expect(classify([{ ...shell('git diff'), status: 'failed' }, { ...call('Read'), status: 'running' }]))
      .toEqual({ key: 'git+read', kinds: ['git', 'read'] })
    expect(classify([call('Bash', null), { ...shell('git diff'), inputOmission: { bytes: 65537 } }, shell('cd /repo && echo done; true')]))
      .toEqual({ key: 'script', kinds: [] })
  })
})
