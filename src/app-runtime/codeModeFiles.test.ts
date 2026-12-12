import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeModeResult } from '../tools/REPLTool/codeModeHost.js'
import { readFileInRange } from '../utils/readFileInRange.js'

type Evidence = {
  transcript: { toolUseResult?: { kind?: string } }[]
  permissionRequests: { request: { tool_name: string; input: unknown } }[]
}

async function withFileHelpers(
  scenario: string,
  check: (result: CodeModeResult, workspace: string, evidence: Evidence) => void | Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-files-')))
  const workspace = join(root, 'workspace')
  const config = join(root, 'config')
  try {
    await Promise.all([mkdir(workspace), mkdir(config)])
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeMode.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential',
        CLAUDE_CODE_USE_OPENAI: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCENARIO: scenario },
    })
    const timer = setTimeout(() => child.kill(), 30_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      if (code !== 0) throw new Error(`Code Mode file helper fixture failed (${code}): ${stderr}\n${stdout}`)
    } finally { clearTimeout(timer) }
    const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as Evidence
    const result = evidence.transcript.find(message => message.toolUseResult?.kind === 'code-mode')?.toolUseResult as CodeModeResult | undefined
    if (!result) throw new Error('Missing Script result')
    await check(result, workspace, evidence)
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('Script file text distinguishes Read outcomes and edit keeps the real single-match receipt', async () => {
  await withFileHelpers('file-helpers', async (result, workspace, evidence) => {
    expect(result.status).toBe('completed')
    const selected = JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)
    expect(selected).toEqual({
      empty: '', raw: '  raw\ntext with genuine \uFFFD\n', atCapLength: 4_000, atCapEnd: 'x\n',
      partial: expect.stringContaining('only part'), missing: expect.stringContaining('could not find'),
      alternate: expect.stringContaining('matching function in a different file'),
      nonText: expect.stringContaining('non-text'), invalid: expect.stringContaining('invalid UTF-8'),
      binary: expect.stringContaining('NUL byte'), ordinaryRead: '\uFFFD(',
      ambiguous: expect.stringContaining('Found 2 matches'),
      editError: false,
    })
    expect(evidence.transcript.some(message => 'toolUseResult' in message &&
      JSON.stringify(message.toolUseResult)?.includes('functionResolution'))).toBe(true)
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ...Array.from({ length: 7 }, () => ['Read', 'completed']),
      ['Read', 'failed'], ['Read', 'failed'], ['Read', 'completed'], ['Edit', 'failed'], ['Edit', 'completed'],
    ])
    expect(result.changedFiles.map(file => file.path)).toEqual(['editable.txt'])
    expect(await readFile(join(workspace, 'editable.txt'), 'utf8')).toBe('after\n')
    expect(await readFile(join(workspace, 'duplicate.txt'), 'utf8')).toBe('before\nbefore\n')
  })
}, 35_000)

test('the file helper rejects a rewritten Read path before delivering substituted text', async () => {
  await withFileHelpers('file-helpers-rewritten', result => {
    expect(result.output).toContain('Read input changed to a different path before execution.')
    expect(result.output).not.toContain('substituted-value')
    expect(result.calls).toMatchObject([{ name: 'Read', status: 'failed' }])
  })
}, 35_000)

test('file helpers preserve the spelling of whitespace-sensitive filenames', async () => {
  await withFileHelpers('file-helpers-whitespace', async (result, workspace) => {
    expect(result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      refusals: Array.from({ length: 4 }, () => expect.stringContaining('leading or trailing whitespace')),
      text: 'leading-source\n',
    })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['Edit', 'completed'],
    ])
    expect(result.changedFiles).toEqual([{ path: './ note.txt' }])
    expect(await readFile(join(workspace, ' note.txt'), 'utf8')).toBe('leading-edited\n')
    expect(await readFile(join(workspace, 'note.txt '), 'utf8')).toBe('trailing-source\n')
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('plain-source\n')
  })
}, 35_000)

test('a Script Edit receipt names the file published through an authorized hook rewrite', async () => {
  await withFileHelpers('file-helpers-edit-rewritten', async (result, workspace) => {
    const actualPath = join(workspace, 'substitute.txt')
    expect(result.status).toBe('completed')
    expect(result.output.split('\n\n[Code Mode]')[0]).toBe(actualPath)
    expect(result.calls).toMatchObject([{ name: 'Edit', status: 'completed' }])
    expect(result.changedFiles).toEqual([{ path: actualPath }])
    expect(await readFile(join(workspace, 'editable.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(actualPath, 'utf8')).toBe('substitute-after\n')
    expect(await readFile(join(workspace, 'substitute.txt '), 'utf8')).toBe('suffix-before\n')
  })
}, 35_000)

test('the edit helper and generic Edit reject whitespace-sensitive paths introduced by a hook', async () => {
  await withFileHelpers('file-helpers-edit-rewrite-whitespace', async (result, workspace) => {
    expect(result.output).toContain('leading or trailing whitespace')
    expect(result.calls).toMatchObject([{ name: 'Edit', status: 'failed' }, { name: 'Edit', status: 'failed' }])
    expect(result.changedFiles).toEqual([])
    expect(await readFile(join(workspace, 'editable.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(join(workspace, 'substitute.txt'), 'utf8')).toBe('substitute-before\n')
    expect(await readFile(join(workspace, 'substitute.txt '), 'utf8')).toBe('suffix-before\n')
  })
}, 35_000)

test('the edit helper uses the ordinary Edit permission request and honors refusal', async () => {
  await withFileHelpers('file-helpers-refused', async (result, workspace, evidence) => {
    expect(evidence.permissionRequests.map(event => event.request)).toEqual([
      expect.objectContaining({ tool_name: 'Edit', input: expect.objectContaining({ old_string: 'before', new_string: 'unexpected' }) }),
    ])
    expect(result.output).toContain('Declined by the user')
    expect(result.changedFiles).toEqual([])
    expect(await readFile(join(workspace, 'editable.txt'), 'utf8')).toBe('before\n')
  })
}, 35_000)

test('a read-only Script pool exposes file and omits edit', async () => {
  await withFileHelpers('file-helpers-no-edit', async (result, workspace) => {
    expect(result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({ read: 'before\n', edit: 'undefined' })
    expect(result.calls.map(call => call.name)).toEqual(['Read'])
    expect(await readFile(join(workspace, 'editable.txt'), 'utf8')).toBe('before\n')
  })
}, 35_000)

test('an unchanged Read receipt cannot stand in for file text', async () => {
  const { readCodeModeFileText } = await import('../tools/REPLTool/codeModeFiles.js')
  expect(() => readCodeModeFileText('/workspace/file.txt', {
    type: 'file_unchanged', file: { filePath: '/workspace/file.txt' },
  })).toThrow('unchanged-file receipt without text')
})

test('file helper validation preserves parent-relative paths and prevents literal path substitutions', async () => {
  const { fileTextInput } = await import('../tools/REPLTool/codeModeFiles.js')
  expect(fileTextInput({ path: '../target.txt' })).toEqual({ file_path: '../target.txt' })
  expect(() => fileTextInput({ path: 'alias/../target.txt' })).toThrow('Resolve parent directory segments')
  expect(() => fileTextInput({ path: '\uD800.txt' })).toThrow('well-formed Unicode file path')
  expect(() => fileTextInput({ path: 'cafe\u0301.txt' })).toThrow('Unicode normalization')
  expect(() => fileTextInput({ path: 'target.txt/' })).toThrow('ends with a filename')
})

test('strict streamed Read decodes a split UTF-8 character and rejects an incomplete final character', async () => {
  const root = await mkdtemp(join(tmpdir(), 'code-mode-streamed-text-'))
  try {
    const path = join(root, 'large.txt')
    const bytes = Buffer.alloc(10 * 1024 * 1024, 0x20)
    const boundary = 512 * 1024
    Buffer.from('\uFFFD\n').copy(bytes, boundary - 1)
    const read = () => readFileInRange(path, 0, 1, undefined, undefined, { requireUtf8Text: true })
    await writeFile(path, bytes)
    expect((await read()).content.endsWith('\uFFFD')).toBe(true)
    bytes[bytes.length - 1] = 0xc3
    await writeFile(path, bytes)
    await expect(read()).rejects.toThrow('invalid UTF-8')
  } finally { await rm(root, { recursive: true, force: true }) }
})
