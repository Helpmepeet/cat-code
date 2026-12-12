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
      // Concurrent reads may complete in either order. Match the child by its
      // verified path and ensure neither receipt was lost or duplicated.
      const matching = audit.filter(item => item.persistedOutputPath === result.saved.path)
      expect(matching).toHaveLength(1)
      expect(matching[0]).toMatchObject({ persistedOutputComplete: true, persistedOutputSize: original.length })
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

test('$ and sh expose exact shell evidence, retained readers and negative results', async () => {
  await withFixture(`
    const args = ["a'b", "a b", "; printf injected", "$HOME", "-dash", 2, ""];
    const task = $\`printf '<%s>\\n' \${args}\`.quiet().timeout(10000);
    const lines = await task.lines();
    const result = await task;
    const quote = $.escape(args[0]);
    const raw = await $\`printf %s \${{raw: quote}}\`.text();
    const literal = await $("printf %s " + quote, 1000).text();
    const flag = await $\`printf %s --label=\${args[1]}\`.text();
    const a = await $\`test ! -e \${"marker.txt"}\`;
    const b = await $\`[ -e \${"missing space"} ]\`;
    const c = await $\`grep nope marker.txt\`;
    const d = await sh\`grep nope marker.txt\`;
    const json = $\`printf '{"n":42}'\`;
    const parsed = await json.json();
    const sync = (await json).json();
    const alias = await sh\`printf alias\`;
    const count = (await $\`printf %s \${"a"}; printf %s $(printf b)\`).text();
    output({lines, original: result.text(), printable: String(result), again: await task.text(),
      whole: task.whole, exit: result.exitCode, raw, literal, flag,
      negative: [a,b,c,d].map(x => [x.exitCode,x.note]), parsed, sync, alias: alias.data.stdout, count});
  `, async workspace => {
    await writeFile(join(workspace, 'marker.txt'), 'marker')
  }, async cell => {
    expect(cell.status).toBe('completed')
    const rows = ["<a'b>", '<a b>', '<; printf injected>', '<$HOME>', '<-dash>', '<2>', '<>', '']
    const text = rows.join('\n')
    expect(JSON.parse(selected(cell))).toEqual({
      lines: rows, original: text, printable: text, again: text, whole: true, exit: 0,
      raw: "a'b", literal: "a'b", flag: '--label=a b',
      negative: [[1, 'Condition is false'], [1, 'Condition is false'], [1, 'No matches found'], [1, 'No matches found']],
      parsed: { n: 42 }, sync: { n: 42 }, alias: 'alias', count: 'ab',
    })
    expect(cell.calls).toHaveLength(11)
    expect(cell.calls[0]?.line).toBe(3)
    expect(cell.calls.every(call => call.status === 'completed')).toBeTrue()
  })
}, TEST_TIMEOUT_MS)

test('$ distinguishes real command failure, malformed shell input, and recovery', async () => {
  await withFixture(`
    const bad = await $\`printf partial; printf notice >&2; exit 7\`.nothrow();
    const end = await $\`printf fail; exit 4\`.throws(false).text();
    let caught;
    try { await $\`printf oops; exit 9\`.nothrow().throws(true); }
    catch (error) { caught = [error instanceof $.ShellError, error.exitCode, error.stdout, error.truncated]; }
    const errors = [];
    for (const attempt of [
      () => $\`printf %s '\${"x"}'\`, () => $\`echo \${undefined}\`, () => $\`echo \${null}\`,
      () => $\`echo \${{raw: "'"}}\${"inside"}\`, () => $("printf bad").timeout(0),
      () => $("printf bad").env({"bad var": "value"}), () => $("printf bad").cwd(""),
    ]) {
      try { await attempt(); } catch (error) { errors.push(error.message); }
    }
    const recovery = await $\`printf ok\`;
    output({bad, end, caught, errors, recovery});
  `, async () => {}, async cell => {
    expect(cell.status).toBe('completed')
    const data = JSON.parse(selected(cell))
    expect(data.bad).toMatchObject({ stdout: 'partialnotice', exitCode: 7, truncated: false, whole: true })
    expect(data.bad.output).toContain('[exit 7]')
    expect(data.end).toBe('fail')
    expect(data.caught).toEqual([true, 9, 'oops', false])
    expect(data.recovery).toMatchObject({ stdout: 'ok', exitCode: 0, whole: true })
    expect(data.errors).toHaveLength(7)
    expect(data.errors[0]).toContain('outside quotes')
    expect(data.errors[3]).toContain('outside quotes')
    expect(cell.calls.map(call => call.status)).toEqual(['failed', 'failed', 'failed', 'completed'])
    expect(cell.output).toContain('7 requests refused before dispatch')
    expect(cell.output).toContain('3 failed, blocked, or cancelled')
  })
}, TEST_TIMEOUT_MS)

test('$ scopes env and cwd, keeps setup visible, and stops after failed setup', async () => {
  await withFixture(`
    const a = await $\`printf '%s:%s' "$PARITY_EXAMPLE" "$MORE"; cat path.txt\`
      .env({PARITY_EXAMPLE:"a 'value; $(printf sneaky)"}).env({MORE:'ok'}).cwd("space 'dir").text();
    const b = await $\`printf '%s' "$PARITY_EXAMPLE"; cat path.txt\`.text();
    const c = await $\`printf before; printf late > leaked.txt\`.cwd("absent").nothrow();
    const d = await $\`pwd\`.text();
    const miss = await $("grep missing path.txt").env({MORE:"literal"});
    output({a,b,failed:c.exitCode !== 0, d:d.trim(), miss:[miss.exitCode,miss.note]})
  `, async workspace => {
    await mkdir(join(workspace, "space 'dir"))
    await writeFile(join(workspace, "space 'dir", 'path.txt'), 'inner')
    await writeFile(join(workspace, 'path.txt'), 'outer')
  }, async (cell, _, workspace) => {
    expect(cell.status).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      a: "a 'value; $(printf sneaky):okinner", b: 'outer', failed: true, d: workspace, miss: [1, 'No matches found'],
    })
    const { command } = cell.calls[0]?.input as { command: string }
    expect(command).toContain('export PARITY_EXAMPLE=')
    expect(command).toContain('cd -- ')
    expect(await Bun.file(join(workspace, 'leaked.txt')).exists()).toBeFalse()
  })
}, TEST_TIMEOUT_MS)

test('$ reads a verified spill once, preserves its preview and reports incomplete failure output', async () => {
  const payload = 'prefix\n' + '0123456789'.repeat(110_000) + '\nTAIL'
  await withFixture(`
    const cmd = $\`cat big.txt\`;
    const text = await cmd.text();
    const out = await cmd;
    const failed = await $\`cat big.txt; exit 5\`.nothrow();
    output({length:text.length, tail:text.slice(-4), whole:cmd.whole, sync:out.text() === out.stdout, previewWhole:out.whole,
      short:out.stdout.length < text.length, spill:out.file, bytes:out.bytes, truncated:out.truncated,
      failure:[failed.exitCode, failed.truncated, failed.whole, !!failed.file],
      preview:preview(out, 6)});
  `, async workspace => {
    await writeFile(join(workspace, 'big.txt'), payload)
  }, async cell => {
    expect(cell.status).toBe('completed')
    const [json, notice] = selected(cell).split('\n')
    expect(notice).toMatch(/Bash at line .*failed command.*output/)
    const data = JSON.parse(json!)
    expect(data).toMatchObject({ length: payload.length, tail: 'TAIL', whole: true, sync: true, short: true, previewWhole: false,
      bytes: payload.length, truncated: true, failure: [5, true, false, false] })
    expect(typeof data.spill).toBe('string')
    expect(data.preview).toContain('prefix')
    expect(data.preview).toContain(data.spill)
    expect(await readFile(data.spill, 'utf8')).toBe(payload)
    expect(cell.calls).toHaveLength(2)
    expect(cell.calls[0]?.savedOutput?.path).toBe(data.spill)
    expect(cell.calls[1]?.savedOutput).toBeUndefined()
    expect(JSON.stringify(cell.calls)).not.toContain('0123456789'.repeat(20_000))
  })
}, TEST_TIMEOUT_MS)

test('$ returns a real timed-out background task and resolves it once with TaskOutput', async () => {
  await withFixture(`
    const cmd = $("printf start; /bin/sleep 0.5; printf end", 60);
    const result = await cmd;
    let error;
    try { result.text(); } catch (e) { error = [e instanceof $.ShellError, e.running.taskId]; }
    const collected = await TaskOutput({task_id:result.running.taskId,block:true,timeout:5000});
    output({exit:result.exitCode,running:result.running,whole:cmd.whole,error,collected});
  `, async () => {}, async (cell, audit) => {
    expect(cell.status).toBe('completed')
    const data = JSON.parse(selected(cell))
    expect(data).toMatchObject({
      exit: null, running: { taskId: audit[0]!.backgroundTaskId, outputPath: expect.any(String) },
      whole: false, error: [true, audit[0]!.backgroundTaskId],
      collected: { retrieval_status: 'success', task: { status: 'completed', output: expect.stringContaining('startend') } },
    })
    expect(cell.calls.map(call => call.name)).toEqual(['Bash', 'TaskOutput'])
  })
}, TEST_TIMEOUT_MS)

test('shell options and outcomes ignore inherited fields and serialization hooks', async () => {
  await withFixture(`
    const isGlobal = self.$ === $ && self.tools === tools && self.output === output
    Object.assign(Object.prototype, {
      env: {INHERITED:"unsafe"}, note: "no match", fullText:"forged", running: {taskId:"fake"},
      toJSON: () => ({dollar:true, command:'printf unexpected'})
    })
    const run = $\`printf '%s%s' "$INHERITED" "$VISIBLE"\`.env({VISIBLE:'ok'})
    const text = await run.text()
    let late, exit
    try { run.nothrow() } catch (error) { late = error.message }
    try { await $\`exit 3\` } catch (error) { exit = error.exitCode }
    for (const key of ['env','note','fullText','running','toJSON']) delete Object.prototype[key]
    return {isGlobal, text, exit, late}
  `, async () => {}, async cell => {
    expect(cell.status).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({ isGlobal: true, text: 'ok', exit: 3, late: expect.stringContaining('before awaiting') })
    expect(cell.calls.map(call => call.status)).toEqual(['completed', 'failed'])
    expect((cell.calls[0]?.input as { command: string }).command).not.toContain('unexpected')
  })
}, TEST_TIMEOUT_MS)
