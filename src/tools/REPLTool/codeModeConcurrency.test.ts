import { expect, test } from 'bun:test'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { BashTool } from '../BashTool/BashTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import { canOverlapCodeModeRead } from './codeModeConcurrency.js'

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
  expect(eligible('rg -l needle src; pwd')).toBe(false)
  expect(eligible('rg -l needle src > files.txt')).toBe(false)
  expect(eligible('rg --pre=/usr/bin/file needle src')).toBe(false)
  expect(eligible('rg -lz needle src')).toBe(false)
  expect(eligible('rg -l needle src', { run_in_background: true })).toBe(false)
  expect(eligible('rg -l needle src', { work_lifetime: 'service' })).toBe(false)
  expect(eligible('rg -l needle src', { dangerouslyDisableSandbox: true })).toBe(false)
  expect(eligible('pyright --project tsconfig.json')).toBe(false)
  expect(eligible('tsc --noEmit')).toBe(false)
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
