import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeModeCall } from '../tools/REPLTool/codeModeDispatch.js'

type ShellCell = { status: string; output: string; calls: CodeModeCall[] }
type ShellAudit = {
  persistedOutputComplete?: true
  persistedOutputPath?: string
  persistedOutputSize?: number
  outputIncomplete?: true
  backgroundTaskId?: string
}
const FIXTURE_TIMEOUT_MS = 50_000
const TEST_TIMEOUT_MS = FIXTURE_TIMEOUT_MS + 5_000
const sh = (command: string) => 'sh`' + command + '`'
const catcher = 'const textError = async command => { try { return await command.text(); } catch (error) { return error.message; } };'
const selected = (cell: ShellCell) => cell.output.split('\n\n[Code Mode]')[0]!

async function withFixture(
  source: string,
  prepare: (workspace: string, config: string) => Promise<void>,
  check: (cell: ShellCell, audit: ShellAudit[], workspace: string) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-shell-text-')))
  const workspace = join(root, 'workspace')
  const config = join(root, 'config')
  try {
    await mkdir(config)
    await mkdir(workspace)
    await prepare(workspace, config)
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModeShellText.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin',
        HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config,
        ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_SHELL_TEST_ROOT: root, CODE_MODE_SHELL_TEST_SOURCE: source,
      },
    })
    const timer = setTimeout(() => child.kill(), FIXTURE_TIMEOUT_MS)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (exit !== 0) throw new Error(`Shell text fixture failed (${exit}): ${stderr}\n${stdout}`)
    const transcript = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as {
      codeMode?: object
      toolUseResult?: ShellAudit & ShellCell & { kind?: string }
    }[]
    const cell = transcript.find(message => message.toolUseResult?.kind === 'code-mode')?.toolUseResult
    if (!cell) throw new Error('Missing Script cell result')
    await check(cell, transcript.flatMap(message => message.codeMode && message.toolUseResult ? [message.toolUseResult] : []), workspace)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('sh.text preserves exact merged text, search no-match, and one call per tag', async () => {
  const command = sh("printf '\\n before \\n'; printf 'warning\\n' >&2; printf 'after'; printf x >> runs.txt")
  await withFixture(`
    const run = ${command};
    const text = await run.text();
    const detailed = await run;
    const original = detailed.data.stdout;
    detailed.data.stdout = 'changed by the guest';
    const textAgain = await run.text();
    const noMatch = await ${sh('grep absent runs.txt')}.text();
    const empty = await ${sh('true')}.text();
    ${catcher}
    const failure = await textError(${sh("printf 'failure-detail' >&2; exit 7")});
    output({text, original, textAgain, noMatch, empty, failure});
  `, async () => {}, async (cell, _, workspace) => {
    expect(cell.status).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      text: '\n before \nwarning\nafter', original: '\n before \nwarning\nafter', textAgain: '\n before \nwarning\nafter',
      noMatch: '', empty: '', failure: expect.stringContaining('failure-detail'),
    })
    expect(cell.calls).toHaveLength(4)
    expect(await readFile(join(workspace, 'runs.txt'), 'utf8')).toBe('x')
  })
}, TEST_TIMEOUT_MS)

test('sh saves exact existing and newly persisted output when JSON escaping exceeds the budget', async () => {
  const existing = Buffer.from('\\'.repeat(50_000))
  const newlyPersisted = Buffer.from('\u0001'.repeat(16_500) + 'ก🙂�\n')
  await withFixture(`
    ${catcher}
    for (const run of [${sh('cat escape.txt')}, ${sh('cat multibyte.txt')}]) {
      const error = await textError(run);
      const result = await run;
      output({error, saved: result.savedOutput, isError: result.isError, complete: result.dataComplete, hasStdout: typeof result.data?.stdout === 'string'});
    }
  `, async workspace => {
    await writeFile(join(workspace, 'escape.txt'), existing)
    await writeFile(join(workspace, 'multibyte.txt'), newlyPersisted)
  }, async (cell, audit) => {
    expect(cell.status).toBe('completed')
    expect(cell.calls).toHaveLength(2)
    const rows = selected(cell).split('\n').map(row => JSON.parse(row))
    for (const [index, original] of [existing, newlyPersisted].entries()) {
      const result = rows[index]
      expect(typeof result.saved?.path).toBe('string')
      expect(result.saved.bytes).toBe(original.length)
      expect(result.error).toContain('96 KiB inline delivery limit')
      expect(result.error).toContain(result.saved.path)
      expect(result.isError).toBe(false)
      expect(result.complete).toBe(false)
      expect(result.hasStdout).toBe(false)
      expect(cell.calls[index]).toMatchObject({ status: 'completed', savedOutput: result.saved })
      expect(audit[index]).toMatchObject({ persistedOutputComplete: true, persistedOutputSize: original.length })
      expect(await readFile(result.saved.path)).toEqual(original)
    }
  })
}, TEST_TIMEOUT_MS)

test.each(['withheld', 'removed', 'changed'] as const)('sh keeps a %s post-hook reference out of guest results', async mode => {
  await withFixture(`
    ${catcher}
    const run = ${sh('cat escape.txt')};
    const error = await textError(run);
    const result = await run;
    output({error, saved: result.savedOutput ?? null, isError: result.isError, complete: result.dataComplete});
  `, async (workspace, config) => {
    await writeFile(join(workspace, 'escape.txt'), '\\'.repeat(50_000))
    const command = mode === 'withheld'
      ? `printf '%s' '{"continue":false,"stopReason":"fixture-withheld"}'`
      : `'${process.execPath}' '${join(config, 'hook.ts')}'`
    if (mode !== 'withheld') {
      await writeFile(join(config, 'hook.ts'), `
        import { readFile, unlink, writeFile } from 'node:fs/promises';
        const path = JSON.parse(await new Response(Bun.stdin.stream()).text()).tool_response.persistedOutputPath;
        if (${JSON.stringify(mode)} === 'removed') await unlink(path);
        else await writeFile(path, Buffer.alloc((await readFile(path)).length, 120));
      `)
    }
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] },
    }))
  }, async (cell, audit) => {
    expect(cell.calls).toHaveLength(1)
    expect(cell.calls[0]).toMatchObject({ status: 'completed' })
    expect(cell.calls[0]?.savedOutput).toBeUndefined()
    const result = JSON.parse(selected(cell))
    expect(result).toEqual({
      error: expect.stringContaining(mode === 'withheld' ? 'withheld' : 'still available'),
      saved: null, isError: true, complete: false,
    })
    expect(audit[0]?.persistedOutputPath).toBeDefined()
    expect(cell.output).not.toContain(audit[0]!.persistedOutputPath!)
  })
}, TEST_TIMEOUT_MS)

test('sh refuses truncated, invalid UTF-8, and interrupted text without a complete saved reference', async () => {
  await withFixture(`
    ${catcher}
    for (const run of [${sh('cat truncated.txt')}, ${sh("printf '\\377'")}, ${sh('cat interrupted.txt; exit 137')}]) {
      const error = await textError(run);
      const result = await run;
      output({error, saved: result.savedOutput ?? null, isError: result.isError});
    }
  `, async workspace => {
    const truncated = join(workspace, 'truncated.txt')
    await writeFile(truncated, '')
    await truncate(truncated, 64 * 1024 * 1024 + 1)
    await writeFile(join(workspace, 'interrupted.txt'), 'x'.repeat(50_000))
  }, async (cell, audit) => {
    expect(cell.status).toBe('completed')
    const rows = selected(cell).split('\n').map(row => JSON.parse(row))
    expect(rows).toEqual([
      { error: expect.stringContaining('truncated'), saved: null, isError: true },
      { error: expect.stringContaining('invalid UTF-8'), saved: null, isError: true },
      { error: expect.stringContaining('Request interrupted'), saved: null, isError: true },
    ])
    expect(selected(cell)).not.toContain('Full output saved to')
    expect(cell.calls.every(call => !call.savedOutput)).toBe(true)
    expect(audit.every(result => !result.persistedOutputComplete)).toBe(true)
  })
}, TEST_TIMEOUT_MS)

test('sh.text refuses still running output after a PreToolUse hook backgrounds Bash', async () => {
  await withFixture(`
    ${catcher}
    const run = ${sh('printf foreground')};
    const error = await textError(run);
    const result = await run;
    output({error, task: result.data?.backgroundTaskId, isError: result.isError});
  `, async (_, config) => {
    const hook = JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', updatedInput: { command: '/bin/sleep 0.3', run_in_background: true, work_lifetime: 'finite' },
    } })
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `printf '%s' '${hook}'` }] }] },
    }))
  }, async (cell, audit) => {
    expect(cell.status).toBe('completed')
    const result = JSON.parse(selected(cell))
    expect(audit[0]?.backgroundTaskId).toBe(result.task)
    expect(result).toMatchObject({ error: expect.stringContaining('still running'), task: expect.any(String), isError: true })
    expect(cell.calls[0]?.savedOutput).toBeUndefined()
  })
}, TEST_TIMEOUT_MS)
