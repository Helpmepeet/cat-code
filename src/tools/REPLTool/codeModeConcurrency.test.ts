import { expect, test } from 'bun:test'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { BashTool } from '../BashTool/BashTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import { canOverlapCodeModeRead, deferredNotebookWriteNames } from './codeModeConcurrency.js'
import { codeModeShellInput } from './codeModeShell.js'

test('deferred notebook writes distinguish persistent names from local shadows', () => {
  for (const target of ['mark', 'globalThis.mark', 'globalThis["mark"]', 'globalThis[`mark`]']) {
    expect([...deferredNotebookWriteNames('await sleep(10); ' + target + ' = 1')]).toEqual(['mark'])
  }
  expect([...deferredNotebookWriteNames('let mark = 0; await sleep(10); mark++')]).toEqual(['mark'])
  expect([...deferredNotebookWriteNames('await sleep(10); { let mark = 0; mark++ }')]).toEqual([])
  expect([...deferredNotebookWriteNames('await sleep(10); function change(mark) { mark = 1 }')]).toEqual([])
})

test('a Script read lane excludes commands that can mutate or outlive the call by request', () => {
  const context = {
    options: { tools: [BashTool] },
    getAppState: getDefaultAppState,
  }
  const eligible = (command: string, options: Record<string, unknown> = {}) =>
    canOverlapCodeModeRead(context, 'Bash', { command, ...options })

  expect(eligible("rg -l 'needle' src")).toBe(true)
  expect(eligible("rg -lF 'needle' src test")).toBe(true)
  const documentedSearch = 'rg -l -0 -F "function retryPolicy(" src'
  expect(eligible(documentedSearch)).toBe(true)
  expect(BashTool.isConcurrencySafe({ command: documentedSearch })).toBe(false)
  expect(eligible(`${documentedSearch} > files.txt`)).toBe(false)
  expect(eligible(`${documentedSearch} --pre=/usr/bin/file`)).toBe(false)
  expect(eligible(`${documentedSearch} --search-zip`)).toBe(false)
  expect(eligible('cat src/readme.txt')).toBe(true)
  expect(eligible('rg -l needle src; pwd')).toBe(true)
  expect(eligible('rg -l needle src > files.txt')).toBe(false)
  expect(eligible('rg --pre=/usr/bin/file needle src')).toBe(false)
  expect(eligible('rg -lz needle src')).toBe(false)
  expect(eligible('rg -l needle src', { run_in_background: true })).toBe(false)
  expect(eligible('rg -l needle src', { work_lifetime: 'service' })).toBe(false)
  expect(eligible('rg -l needle src', { dangerouslyDisableSandbox: true })).toBe(false)
  expect(eligible('pyright --project tsconfig.json')).toBe(false)
  expect(eligible('tsc --noEmit')).toBe(false)
})

test('compound source inspections share the read lane only when every command qualifies', () => {
  const context = { options: { tools: [BashTool] }, getAppState: getDefaultAppState }
  const eligible = (command: string) => canOverlapCodeModeRead(context, 'Bash', { command })
  for (const command of [
    "rg -n 'mouse|gesture' src; rg -n 'scroll' src",
    "sed -n '40,103p;110,140p' src/Terminal.zig; cat src/Readme.md",
    'rg -n mouse src | grep -i -e gesture -e mouse | head -55',
    'rg --files src | grep -i -e gesture -e mouse | head -55',
    'cat x; cat y',
    'rg -l -0 -F needle src; cat x',
  ]) expect(eligible(command)).toBe(true)

  for (const command of [
    'cat x; touch y',
    'cat x | tee y',
    'cat x > y; cat y',
    'cat x & cat y',
    'cat x; cd y; cat z',
    'cat x; PATH=/tmp rg needle src',
    'cat x; rg -z needle src',
    'cat x; rg --pre=/usr/bin/file needle src',
    'rg --files --pre=/usr/bin/file src | head -55',
    'cat x; rg --search-zip needle src',
    "cat x; sed -n '1,5w y' src",
    "cat x; sed -i 's/x/y/' z",
    'cat x; grep -i -e needle $(touch y)',
    'cat x; head -55 <(touch y)',
    'cat x; cat y |',
    'cat x; # cat y',
    'cat x; rm y',
  ]) expect(eligible(command)).toBe(false)
})

test('read-only git joins the read lane and every other git command keeps its turn', () => {
  const context = { options: { tools: [BashTool] }, getAppState: getDefaultAppState }
  const eligible = (command: string) => canOverlapCodeModeRead(context, 'Bash', { command })
  for (const command of [
    'git status --short', 'git diff --stat HEAD~3', 'git diff HEAD -- src/a.ts', 'git log --oneline -5',
    'git show HEAD:src/a.ts | head -50', 'git status --short; git diff --stat',
  ]) expect(eligible(command), command).toBe(true)
  for (const command of [
    'git', 'git add x', 'git commit -m x', 'git stash', 'git checkout x', 'git fetch', 'git branch',
    'git status; git add x', 'git diff > x', 'git diff --output=x', 'git log --output=x', 'git show --output=x HEAD',
    'git diff --ext-diff', 'git -c core.pager=x status',
  ]) expect(eligible(command), command).toBe(false)
})

test('only the trusted, unchanged shell helper preamble can be scoped to an invocation', () => {
  const context = { options: { tools: [BashTool] }, getAppState: getDefaultAppState }
  const { input, helper } = codeModeShellInput({
    dollar: true,
    cwd: "/tmp/a'b",
    env: { LC_ALL: 'C', NO_COLOR: '1' },
    command: "cat x; sed -n '40,103p;110,140p' y; rg mouse src | grep -i -e gesture -e mouse | head -55",
  })
  const scoped = { ...context, codeModeShellHelper: helper }
  expect(canOverlapCodeModeRead(context, 'Bash', input, helper)).toBe(true)
  expect(canOverlapCodeModeRead(scoped, 'Bash', { ...input })).toBe(true)
  expect(canOverlapCodeModeRead(context, 'Bash', input)).toBe(false)
  expect(canOverlapCodeModeRead(scoped, 'Bash', input, false)).toBe(false)
  expect(canOverlapCodeModeRead(scoped, 'Bash', { ...input, command: input.command + '; touch z' })).toBe(false)
  for (const env of [{ PATH: '/tmp/bin' }, { RIPGREP_CONFIG_PATH: 'config' }, { BASH_ENV: 'startup.sh' }]) {
    const bad = codeModeShellInput({ dollar: true, cwd: '/tmp/repo', env, command: 'rg mouse src' })
    expect(canOverlapCodeModeRead(context, 'Bash', bad.input, bad.helper)).toBe(false)
  }
  const cwdOnly = codeModeShellInput({ dollar: true, cwd: '/tmp/repo', command: 'cat x; cat y' })
  expect(canOverlapCodeModeRead(context, 'Bash', cwdOnly.input, cwdOnly.helper)).toBe(true)
  const mutation = codeModeShellInput({ dollar: true, cwd: '/tmp/repo', command: 'cat x; touch y' })
  expect(canOverlapCodeModeRead(context, 'Bash', mutation.input, mutation.helper)).toBe(false)
})

test('Script uses native read identity and preserves pending instruction barriers', () => {
  const context = {
    options: { tools: [BashTool, FileReadTool, GrepTool, GlobTool] },
    getAppState: getDefaultAppState,
    nestedMemoryAttachmentTriggers: new Set<string>(),
  }
  expect(canOverlapCodeModeRead(context, 'Read', { file_path: 'source.ts' })).toBe(true)
  expect(canOverlapCodeModeRead(context, 'Read', { file_path: 'work.ipynb' })).toBe(false)
  expect(canOverlapCodeModeRead(context, 'Glob', { pattern: '*.ts', path: 'src' })).toBe(true)
  expect(canOverlapCodeModeRead(context, 'Grep', { pattern: 'needle', path: 'src' })).toBe(false)
  context.nestedMemoryAttachmentTriggers!.add('src/source.ts')
  expect(canOverlapCodeModeRead(context, 'Bash', { command: 'rg -l -0 -F needle src' })).toBe(false)
  expect(canOverlapCodeModeRead(context, 'Read', { file_path: 'source.ts' })).toBe(false)
  const overridden = { ...context, nestedMemoryAttachmentTriggers: undefined, options: { ...context.options, tools: [{ ...BashTool }] } }
  expect(canOverlapCodeModeRead(overridden, 'Bash', { command: 'rg -l needle src' })).toBe(false)
})
