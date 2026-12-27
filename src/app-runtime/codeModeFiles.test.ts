import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../types/message.js'
import type { CodeModeResult } from '../tools/REPLTool/codeModeHost.js'
import { readFileInRange } from '../utils/readFileInRange.js'

type Evidence = {
  transcript: Message[]
  modelBodies: { messages: unknown[] }[]
  permissionRequests: { request: { tool_name: string; input: unknown } }[]
}

function scriptResults(evidence: Evidence): CodeModeResult[] {
  return evidence.transcript.flatMap(message => {
    const result = message.type === 'user' ? message.toolUseResult : undefined
    return result && typeof result === 'object' && 'kind' in result && result.kind === 'code-mode' ? [result as CodeModeResult] : []
  })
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
        CLAUDE_CODE_USE_OPENAI: scenario.startsWith('file-parity-patch-edit') ? '1' : '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCENARIO: scenario },
    })
    const timer = setTimeout(() => child.kill(), 30_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      if (code !== 0) throw new Error(`Code Mode file helper fixture failed (${code}): ${stderr}\n${stdout}`)
    } finally { clearTimeout(timer) }
    const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as Evidence
    const result = scriptResults(evidence)[0]
    if (!result) throw new Error('Missing Script result')
    await check(result, workspace, evidence)
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('Script file text distinguishes Read outcomes and edit keeps the real single-match receipt', async () => {
  await withFileHelpers('file-helpers', async (result, workspace, evidence) => {
    expect(result.status).toBe('completed')
    const selected = JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)
    expect(selected).toEqual({
      empty: '', raw: '\uFEFF  raw\r\ntext with genuine \uFFFD\r\n', atCapLength: 4_000, atCapEnd: 'x\n',
      beyondDefaultPage: 'x\n'.repeat(2_000) + 'more', missing: expect.stringContaining('could not find'),
      alternate: expect.stringContaining('matching function in a different file'),
      nonText: expect.stringContaining('non-text'), invalid: expect.stringContaining('invalid UTF-8'),
      binary: expect.stringContaining('NUL byte'), ordinaryRead: '\uFFFD(',
      ambiguous: expect.stringMatching(/Found 2 matches.*line 1.*line 2/),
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

test('Script file methods read independently and preserve exact UTF-8 and line ranges', async () => {
  await withFileHelpers('file-parity-reads', (result, workspace, evidence) => {
    expect(result.error ?? result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      name: 'exact.txt',
      before: '\uFEFFone\r\ntwo\r\nthree\n',
      after: 'new\n',
      lines: ['one', 'two', 'three', ''],
      slice: 'two',
      zero: '',
      exists: true,
      binary: true,
      missing: false,
      data: { answer: 42 },
      large: 'selected',
      max: 1_000_000,
    })
    expect(result.calls.map(call => call.name)).toEqual([
      'Read', 'Write', 'Read', 'Read', 'Read', 'Read', 'Read', 'Read', 'Read', 'Read', 'Read', 'Read',
    ])
    const missing = evidence.transcript.find(row => row.type === 'user' &&
      row.toolUseResult && typeof row.toolUseResult === 'object' &&
      'type' in row.toolUseResult && row.toolUseResult.type === 'not_found')
    expect(missing).toMatchObject({
      message: { content: [{ type: 'tool_result', content: `File does not exist: ${JSON.stringify(join(workspace, 'missing.txt'))}` }] },
    })
    expect(evidence.permissionRequests).toEqual([])
  })
}, 35_000)

test('Script writes report published byte counts and exact edit batches preflight all anchors', async () => {
  await withFileHelpers('file-parity-mutations', async (result, workspace) => {
    expect(result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      written: 8,
      utf16: 4,
      once: { ok: true, replacements: 1 },
      duplicates: 2,
      all: { ok: true, replacements: 4 },
      soft: { ok: false, replacements: 0, error: expect.stringContaining('Batch edit 2: Exact anchor not found') },
    })
    expect(await readFile(join(workspace, 'new/deep.txt'), 'utf8')).toBe('hé🙂\n')
    expect(await readFile(join(workspace, 'encoded.txt'), 'utf16le')).toBe('é\n')
    expect(await readFile(join(workspace, 'unread.txt'), 'utf8')).toBe('after\n')
    expect(await readFile(join(workspace, 'duplicate.txt'), 'utf8')).toBe('after\nafter\n')
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('final\r\nfinal\r\nkeep\n')
    expect(result.calls.map(call => call.name)).toEqual(['Write', 'Write', 'Edit', 'Edit', 'Read', 'Edit', 'Edit', 'Read'])
  })
}, 35_000)

test('a replacement of the file between approved batch edits prevents applying the next edit', async () => {
  await withFileHelpers('file-parity-batch-interference', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 2, error: expect.stringContaining('The file changed after batch edit preflight'),
    })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['Edit', 'completed'], ['Edit', 'failed'],
    ])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('next\nnext\n')
  })
}, 35_000)

test('an Edit input rewrite cannot redirect a preflighted batch', async () => {
  await withFileHelpers('file-parity-batch-rewrite', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 0, error: expect.stringContaining('Edit input changed after batch preflight'),
    })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([['Read', 'completed'], ['Edit', 'failed']])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('old\nold\n')
    expect(await readFile(join(workspace, 'other.txt'), 'utf8')).toBe('old\nold\n')
  })
}, 35_000)

test('a later batch permission refusal preserves completed edits and their evidence', async () => {
  await withFileHelpers('file-parity-batch-refused', async (result, workspace, evidence) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 2, error: expect.stringContaining('Declined by the user'),
    })
    expect(evidence.permissionRequests.map(event => event.request.tool_name)).toEqual(['Edit', 'Edit'])
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['Edit', 'completed'], ['Edit', 'failed'],
    ])
    expect(result.changedFiles).toEqual([{ path: 'batch.txt' }])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('next\nnext\n')
  })
}, 35_000)

test('write and edit shortcuts are absent in a read-only pool', async () => {
  await withFileHelpers('file-parity-readonly', result => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      read: 'function', write: 'undefined', edit: 'undefined',
    })
    expect(result.calls).toEqual([])
  })
}, 35_000)

test('Script edit treats replacement bytes literally and returns no-op and closest-anchor evidence', async () => {
  await withFileHelpers('file-parity-exact', async (result, workspace) => {
    expect(result.error ?? result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      unchanged: { ok: true, replacements: 0 },
      missing: { ok: false, replacements: 0, error: expect.stringContaining('Closest match appears on line 1') },
      literal: 2,
      deleteExact: 1,
    })
    expect(result.changedFiles).toEqual([{ path: 'literal.txt' }])
    expect(await readFile(join(workspace, 'no-op.txt'), 'utf8')).toBe('same\n')
    expect(await readFile(join(workspace, 'literal.txt'), 'utf8')).toBe(
      'const phrase = “quoted”\r\n$& $&\n\nlast\n',
    )
  })
}, 35_000)

test('a Read post-hook sees the full exact text and can prevent guest delivery', async () => {
  await withFileHelpers('file-parity-read-hook-stop', (result, _workspace, evidence) => {
    expect(JSON.stringify(evidence.transcript)).toContain('READ_HOOK_SAW_COMPLETE_TEXT')
    expect(result.output).not.toContain('HIDDEN_PAYLOAD_MARKER')
    expect(result.calls).toMatchObject([{ name: 'Read', status: 'completed' }])
  })
}, 35_000)

test('single exact Edit bounds output growth before publication and permits local changes in large files', async () => {
  await withFileHelpers('file-parity-single-edit-growth', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      oversized: { ok: false, replacements: 0, error: expect.stringContaining('grow the file by more than 2 MiB') },
      local: { ok: true, replacements: 1 },
    })
    expect(result.changedFiles).toEqual([{ path: 'already-large.txt' }])
    expect(await readFile(join(workspace, 'growth.txt'))).toEqual(
      Buffer.from('\uFEFF' + 'x\n'.repeat(640), 'utf16le'),
    )
    expect(await readFile(join(workspace, 'already-large.txt'), 'utf8')).toBe(
      'a slightly longer unique-anchor\n' + 'p'.repeat(3 * 1024 * 1024),
    )
  })
}, 35_000)

test('a blocking Read post-hook withholds exact guest text while preserving the child receipt', async () => {
  await withFileHelpers('file-parity-read-hook-block', (result, _workspace, evidence) => {
    const transcript = JSON.stringify(evidence.transcript)
    expect(transcript).toContain('READ_HOOK_DECLINED_COMPLETE_TEXT')
    expect(transcript).not.toContain('HIDDEN_PAYLOAD_MARKER')
    expect(result.output).toMatch(/withheld|blocked/)
    expect(result.calls).toMatchObject([{ name: 'Read', status: 'completed' }])
  })
}, 35_000)

test('a Read rewrite cannot substitute a different range in the verified file', async () => {
  await withFileHelpers('file-parity-read-range-rewrite', result => {
    expect(result.output).toContain('Read input changed to a different range before execution')
    expect(result.output).not.toContain('HIDDEN_PAYLOAD_MARKER')
    expect(result.calls).toMatchObject([{ name: 'Read', status: 'failed' }])
  })
}, 35_000)

test('wide patch edits preflight every anchor and replay expanded batches without a cumulative input cutoff', async () => {
  await withFileHelpers('file-parity-patch-edit-wide', async (result, workspace) => {
    expect(result.error ?? result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toMatchObject({
      failed: { ok: false, replacements: 0, error: expect.stringContaining('Batch edit 2') }, count: 3,
    })
    expect(result.calls.map(call => call.name)).toEqual(['Read', 'Read', 'apply_patch', 'apply_patch', 'apply_patch'])
    expect(result.changedFiles).toEqual([{ path: join(workspace, 'wide.txt') }])
    expect(await readFile(join(workspace, 'wide.txt'), 'utf8') === 'x'.repeat(400_000) + 'end\n').toBe(true)
  })
}, 35_000)

test('a native patch-only pool supports exact literal Edit without granting Edit or Write', async () => {
  await withFileHelpers('file-parity-patch-edit', async (result, workspace, evidence) => {
    expect(result.error ?? result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      single: 2, noop: 0, batch: 4, crlf: 1,
      missing: { ok: false, replacements: 0, error: expect.stringContaining('Exact anchor not found') },
      mixed: { ok: false, replacements: 0, error: expect.stringContaining('without changing line endings') },
    })
    expect(result.calls.map(call => call.name)).toEqual([
      'Read', 'apply_patch', 'Read', 'apply_patch', 'Read', 'apply_patch', 'apply_patch', 'Read', 'Read', 'Read', 'apply_patch',
    ])
    expect(evidence.permissionRequests).toEqual([])
    expect(result.changedFiles.map(file => file.path).sort()).toEqual([join(workspace, 'batch.txt'), join(workspace, 'single.txt'), join(workspace, 'uniform.txt')])
    expect(await readFile(join(workspace, 'single.txt'), 'utf8')).toBe('prefix $&\n$& suffix')
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('last\nlast\n')
    expect(await readFile(join(workspace, 'mixed.txt'), 'utf8')).toBe('old\r\nkeep\n')
    expect(await readFile(join(workspace, 'uniform.txt'), 'utf8')).toBe('new\r\nkeep\r\n')
  })
}, 35_000)

test('handled multi-file patch failures identify only the paths that could not be restored', async () => {
  await withFileHelpers('file-parity-patch-edit-recovery', async (result, workspace, evidence) => {
    expect(result.status, result.output).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({ handled: true })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([['apply_patch', 'failed']])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('intervening change\n')
    expect(await readFile(join(workspace, 'other.txt'), 'utf8')).toBe('old\nold\n')
    expect(result.changedFiles).toEqual([])
    const recovery = 'Could not restore 1 path'
    expect(result.output).toContain(recovery)
    expect(result.output).toContain(join(workspace, 'batch.txt'))
    expect(JSON.stringify(evidence.modelBodies[1]?.messages)).toContain(recovery)
  })
}, 35_000)

test('native patch edit refuses a same-content inode replacement between children', async () => {
  await withFileHelpers('file-parity-patch-edit-race', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 2, error: expect.stringContaining('changed after'),
    })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['apply_patch', 'completed'], ['apply_patch', 'failed'],
    ])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('next\nnext\n')
  })
}, 35_000)

test('native patch edit rejects retargeting by an otherwise authorized hook', async () => {
  await withFileHelpers('file-parity-patch-edit-rewrite', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 0, error: expect.stringContaining('apply_patch input changed after exact edit preflight'),
    })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([['Read', 'completed'], ['apply_patch', 'failed']])
    expect(result.changedFiles).toEqual([])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('old\nold\n')
    expect(await readFile(join(workspace, 'other.txt'), 'utf8')).toBe('old\nold\n')
  })
}, 35_000)

test('a later native patch permission refusal preserves the earlier exact edit', async () => {
  await withFileHelpers('file-parity-patch-edit-refused', async (result, workspace, evidence) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 2, error: expect.stringContaining('Declined by the user'),
    })
    expect(evidence.permissionRequests.map(event => event.request.tool_name)).toEqual(['apply_patch', 'apply_patch'])
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['apply_patch', 'completed'], ['apply_patch', 'failed'],
    ])
    expect(result.changedFiles).toEqual([{ path: join(workspace, 'batch.txt') }])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('next\nnext\n')
  })
}, 35_000)

test('a scoped Edit deny remains effective in the patch-only provider pool', async () => {
  await withFileHelpers('file-parity-patch-edit-path-denied', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 0, error: expect.stringMatching(/denied|permission/i),
    })
    expect(result.calls.every(call => call.name !== 'apply_patch' || call.status !== 'completed')).toBe(true)
    expect(result.changedFiles).toEqual([])
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('old\nold\n')
  })
}, 35_000)

test('file methods handle empty and large CRLF ranges and retain the original path and BOM JSON semantics across edits', async () => {
  await withFileHelpers('file-parity-method-edges', async (first, workspace, evidence) => {
    expect(first.error ?? first.status).toBe('completed')
    expect(JSON.parse(first.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      originalName: 'bom.json',
      rawBom: 0xfeff,
      empty: { lines: [''], whole: '', beyond: '' },
      uniform: { length: 125_002, first: 'row', last: 'last', tail: '' },
      firstRange: 'row\nrow',
      lastRange: 'last\n',
      beyond: '',
      zero: '',
      oversized: expect.stringContaining('Read returned only part'),
      oversizedTail: 'larger file tail',
    })
    const results = scriptResults(evidence)
    expect(results).toHaveLength(2)
    const last = results[1]!
    expect(last.error ?? last.status).toBe('completed')
    expect(JSON.parse(last.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      before: { name: 'author', marker: '\uFEFF' },
      after: { name: 'editor', marker: '\uFEFF' },
      edits: { ok: true, replacements: 2 },
      failed: { ok: false, replacements: 0, error: expect.stringContaining('Exact anchor not found') },
      malformed: 'SyntaxError',
      rawBom: 0xfeff,
    })
    expect(last.calls.map(call => call.name)).toEqual(['Read', 'Read', 'Edit', 'Edit', 'Read', 'Read', 'Read', 'Read'])
    expect(last.changedFiles).toEqual([{ path: 'bom.json' }])
    expect(await readFile(join(workspace, 'bom.json'), 'utf8')).toBe('\uFEFF' + JSON.stringify({ name: 'editor', marker: '\uFEFF' }))
    expect(await readFile(join(workspace, 'decoy.json'), 'utf8')).toBe('{"name":"wrong"}')
  })
}, 35_000)

test('a no-op Edit still rejects multiple anchors unless all was requested', async () => {
  await withFileHelpers('file-parity-ambiguous-noop', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      single: { ok: false, replacements: 0, error: expect.stringMatching(/Found 2 matches.*line 1.*line 2/) },
      batch: { ok: false, replacements: 0, error: expect.stringMatching(/Found 2 matches.*line 1.*line 2/) },
      all: { ok: true, replacements: 0 },
    })
    expect(result.changedFiles).toEqual([])
    expect(await readFile(join(workspace, 'ambiguous.txt'), 'utf8')).toBe('same\nsame\n')
  })
}, 35_000)

test('a withheld batch Edit reports confirmed replacements and advises checking for hidden effects', async () => {
  await withFileHelpers('file-parity-batch-withheld', async (result, workspace) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 1, error: expect.stringContaining('may already have changed the file'),
    })
    expect(result.output).toContain('Confirmed replacements: 1')
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['Edit', 'completed'], ['Edit', 'completed'],
    ])
    expect(result.calls[2]?.result).toMatchObject({
      isError: true, content: expect.stringContaining('withheld'), dataComplete: false,
    })
    expect(await readFile(join(workspace, 'batch.txt'), 'utf8')).toBe('blocked\n')
  })
}, 35_000)

test('native batch Edit checks every serialized child input before publishing the first replacement', async () => {
  await withFileHelpers('file-parity-large-batch-input', async (result, workspace) => {
    expect(result.error ?? result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 0, error: expect.stringMatching(/Batch edit 2: .*2 MiB/),
    })
    expect(result.calls.map(call => call.name)).toEqual(['Read'])
    expect(result.changedFiles).toEqual([])
    expect(await readFile(join(workspace, 'large.txt'), 'utf8') === 'needle\n' + 'x'.repeat(3 * 1024 * 1024) + '\nTAIL\n').toBe(true)
  })
}, 35_000)

test('native batch Edit bounds its snapshot independently of large guest text reads', async () => {
  await withFileHelpers('file-parity-large-batch', async (result, workspace) => {
    expect(result.error ?? result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      edited: { ok: true, replacements: 2 },
      over: { ok: false, replacements: 0, error: expect.stringContaining('Use a single edit() for an independently safe change') },
      growth: { ok: false, replacements: 0, error: expect.stringContaining('Batch edit 2: This batch would grow') },
      fullLength: 3 * 1024 * 1024 + 'changed\n\nEND\n'.length,
      tail: 'END',
    })
    expect(result.calls.map(call => [call.name, call.status])).toEqual([
      ['Read', 'completed'], ['Edit', 'completed'], ['Edit', 'completed'],
      ['Read', 'failed'], ['Read', 'completed'], ['Read', 'completed'], ['Read', 'completed'],
    ])
    expect(result.changedFiles).toEqual([{ path: 'large.txt' }])
    expect(await readFile(join(workspace, 'large.txt'), 'utf8') === 'changed\n' + 'x'.repeat(3 * 1024 * 1024) + '\nEND\n').toBe(true)
    expect(await readFile(join(workspace, 'oversized.txt'), 'utf8') === 'needle\n' + 'y'.repeat(4 * 1024 * 1024)).toBe(true)
    expect(await readFile(join(workspace, 'growth.txt'), 'utf8')).toBe('x'.repeat(1500) + '\n')
  })
}, 35_000)

test('a Read post-hook can withhold an expanded native batch snapshot before any edit', async () => {
  await withFileHelpers('file-parity-large-batch-hook-withheld', async (result, workspace, evidence) => {
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      ok: false, replacements: 0, error: expect.stringContaining('Read output was withheld'),
    })
    expect(JSON.stringify(evidence.transcript)).toContain('LARGE_BATCH_READ_VETO')
    expect(result.output).not.toContain('LARGE_BATCH_PRIVATE_MARKER')
    expect(result.calls.map(call => call.name)).toEqual(['Read'])
    expect(result.changedFiles).toEqual([])
    expect((await readFile(join(workspace, 'large.txt'), 'utf8')).startsWith('needle\n')).toBe(true)
  })
}, 35_000)

test('relative changes after a persistent cd refer to the published files and scoped cwd stays local', async () => {
  await withFileHelpers('file-parity-cwd', async (result, workspace, evidence) => {
    expect(result.status).toBe('completed')
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      here: 'child', fromRoot: 'root', stillHere: 'edited',
    })
    expect(await readFile(join(workspace, 'target.txt'), 'utf8')).toBe('root')
    expect(await readFile(join(workspace, 'part/target.txt'), 'utf8')).toBe('edited')
    expect(await readFile(join(workspace, 'part/new.txt'), 'utf8')).toBe('created')
    const paths = result.changedFiles.map(file => file.path.startsWith('/') ? file.path : join(workspace, file.path)).sort()
    expect(paths).toEqual(['part/new.txt', 'part/target.txt', 'target.txt'].map(name => join(workspace, name)))
    const nested = join(workspace, 'part/target.txt')
    expect(result.calls.slice(3, 6)).toMatchObject([
      { name: 'Read', input: { file_path: nested } },
      { name: 'Edit', input: { file_path: nested } },
      { name: 'Write', input: { file_path: join(workspace, 'part/new.txt') } },
    ])
    const { getOriginalCwd, setOriginalCwd } = await import('../bootstrap/state.js')
    const { collectScriptEffects } = await import('../tools/REPLTool/codeModeRecoveryEvidence.js')
    const previousCwd = getOriginalCwd()
    try {
      setOriginalCwd(workspace)
      // Simulate losing the terminal frame. Reconstruct solely from the
      // virtual child input/result pairs captured by the real engine.
      const replay = collectScriptEffects({
        result: { ...result, status: 'running', changedFiles: [], calls: [] }, source: 'fixture',
      }, evidence.transcript)
      expect([...replay.changedFiles.values()]).toEqual(result.changedFiles)
      expect([...replay.calls.values()].slice(3, 6)).toMatchObject([
        { input: { file_path: nested } }, { input: { file_path: nested } },
        { input: { file_path: join(workspace, 'part/new.txt') } },
      ])
    } finally { setOriginalCwd(previousCwd) }
  })
}, 35_000)
