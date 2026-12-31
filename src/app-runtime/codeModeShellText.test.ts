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
  options: { desktopLocale?: boolean } = {},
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
        ...(options.desktopLocale && { CODE_MODE_SHELL_TEST_DESKTOP_LOCALE: '1' }),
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
    const cell = transcript.findLast(message => message.toolUseResult?.kind === 'code-mode')?.toolUseResult
    if (!cell) throw new Error('Missing Script cell result')
    await check(cell, transcript.flatMap(message => message.codeMode && message.toolUseResult ? [message.toolUseResult] : []), workspace)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test.skipIf(process.platform !== 'darwin')('desktop Script shell commands default to UTF-8 without overriding a command locale', async () => {
  await withFixture(`
    const normal = $\`/usr/bin/cut -c1 thai.txt\`;
    const explicit = $\`/usr/bin/cut -c1 thai.txt | /usr/bin/xxd -p\`.env({ LANG: 'C' });
    output([await normal.text(), await explicit.text()]);
  `, async workspace => {
    await writeFile(join(workspace, 'thai.txt'), 'กขค\n')
  }, async cell => {
    expect(cell.status).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual(['ก\n', 'e00a\n'])
  }, { desktopLocale: true })
}, TEST_TIMEOUT_MS)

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

test('a returned shell result shows captured output once and retains failure, range and exit evidence', async () => {
  await withFixture(`
    const [check, listing] = await Promise.all([
      $("cat noisy.log; exit 1").nothrow(), $("printf fixture-listing")
    ]);
    const retained = await check.readRange(check.savedBytes - 10, 10);
    return {check, listing, tail: retained.text,
      printable: check.output.endsWith("[exit 1]") && String(check) === check.output};
  `, async workspace => {
    await writeFile(join(workspace, 'noisy.log'), 'fixture-begin\n' + 'ok\n'.repeat(24000) + '2 failures')
  }, async cell => {
    expect(cell.status).toBe('completed')
    const text = selected(cell)
    const value = JSON.parse(text)
    expect(value.check).toMatchObject({ exitCode: 1, whole: false, truncated: true, spillComplete: true })
    expect(value.check.stdout).toStartWith('fixture-begin')
    expect(value.check.file).toBeString()
    expect(value.listing).toMatchObject({ exitCode: 0, whole: true, stdout: 'fixture-listing' })
    expect(value.tail).toBe('2 failures')
    expect(value.printable).toBe(true)
    expect(text.match(/fixture-begin/g)).toHaveLength(1)
    expect(text.match(/fixture-listing/g)).toHaveLength(1)
    expect(cell.calls.map(call => call.status)).toEqual(['failed', 'completed'])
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

test('$ runs compound shell arguments and shows the quoted commands to the engine', async () => {
  await withFixture([
    'const paths = ["a file", "b; $(printf wrong)"];',
    'const loop = await $`for f in ${paths}; do printf "<%s>" "$f"; done`.text();',
    'const rev = await $`printf "%s " HEAD^ ${"base"}^ head_sha=${paths[0]}`.text();',
    'const cli = "printenv";',
    'const env = await $`EXAMPLE=${paths[1]} ${cli} EXAMPLE`.text();',
    'output({loop, rev, env});',
  ].join('\n'), async () => {}, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      loop: '<a file><b; $(printf wrong)>', rev: 'HEAD^ base^ head_sha=a file ', env: 'b; $(printf wrong)\n',
    })
    expect(cell.calls.map(call => (call.input as { command: string }).command)).toEqual([
      `for f in 'a file' 'b; $(printf wrong)'; do printf "<%s>" "$f"; done`,
      `printf "%s " HEAD^ 'base'^ head_sha='a file'`,
      `EXAMPLE='b; $(printf wrong)' 'printenv' EXAMPLE`,
    ])
  })
}, TEST_TIMEOUT_MS)

test('$ uses contextual operands without losing the literal data or the recorded Bash command', async () => {
  const value = "marker 'with; $(printf wrong)"
  await withFixture([
    'const value = ' + JSON.stringify(value) + ';',
    'const mode = await $`if [[ -f ${value} && -r ${value} ]]; then export MODE=${value}; printenv MODE; fi`.text();',
    'const heredoc = await $`cat <<"EOF"\nbody\nEOF\nprintf "<%s><%s>" stem${[]}.txt ${value}`.text();',
    'const here = await $`cat <<< ${value}`.text();',
    'const nested = await $`echo "$(printf %s ${value})"`.text();',
    'const paths = await $`printf %s ${value} > ${value}.log; cat < ${value}.log > ${["copy log"]}; cat < "copy log"`.text();',
    'const refused = [];',
    'for (const attempt of [() => $`export RANDOM=${value}`, () => $`cat > ${["a", "b"]}`,',
    '  () => $`[[ -f ${value} && 0 -eq ${value} ]]`, () => $`repeat ${"1+1"} do printf .; done`,',
    '  () => $`cat <<EOF\n${value}\nEOF`]) {',
    '  try { await attempt(); } catch (e) { refused.push(e.message); }',
    '}',
    'output({mode, heredoc, here, nested, paths, refused});',
  ].join('\n'), async workspace => {
    await writeFile(join(workspace, value), 'fixture')
  }, async (cell, _, workspace) => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      mode: value + '\n', heredoc: `body\n<stem.txt><${value}>`, here: value + '\n', nested: value + '\n', paths: value,
      refused: ['shell controls', 'one path', 'arithmetic', 'arithmetic', 'heredoc'].map(message => expect.stringContaining(message)),
    })
    const quoted = "'" + value.replaceAll("'", "'\\''") + "'"
    expect(cell.calls.map(call => (call.input as { command: string }).command)).toEqual([
      `if [[ -f ${quoted} && -r ${quoted} ]]; then export MODE=${quoted}; printenv MODE; fi`,
      `cat <<"EOF"\nbody\nEOF\nprintf "<%s><%s>" stem.txt ${quoted}`,
      `cat <<< ${quoted}`,
      `echo "$(printf %s ${quoted})"`,
      `printf %s ${quoted} > ${quoted}.log; cat < ${quoted}.log > 'copy log'; cat < "copy log"`,
    ])
    expect(await readFile(join(workspace, 'copy log'), 'utf8')).toBe(value)
  })
}, TEST_TIMEOUT_MS)

test('$ chains genuine results using immutable stdout and removes exactly one LF', async () => {
  await withFixture([
    'const value = ' + JSON.stringify("an argument 'with; $(printf wrong) *") + ';',
    'const original = await $`printf "%s\\n\\n" ${value}`;',
    'let getters = 0;',
    'Object.defineProperty(original, "stdout", {get() { getters++; throw Error("guest stdout getter"); }});',
    'original.whole = false;',
    'const chained = await $`printf "<%s>" ${original}`.text();',
    'const direct = await $`printf "<%s>" ${await $`printf "\\n"`}`.text();',
    'const fake = {get stdout() { getters++; return value; }, get raw() { getters++; return value; }};',
    'const proxy = new Proxy({raw: value}, {ownKeys() { getters++; return ["raw"]; }});',
    'const accessors = [value]; Object.defineProperty(accessors, "0", {get() { getters++; return value; }});',
    'const nonzero = await $("printf failed; exit 7").nothrow();',
    'const failed = await $`printf "<%s>" ${nonzero}`.text();',
    'const legacy = await sh`printf legacy`;',
    'const job = $`printf immediate`;',
    'const errors = [];',
    'for (const bad of [fake, proxy, accessors, job, legacy, {raw: 42}, {stdout: value, whole: true}]) {',
    '  try { await $`printf %s ${bad}`; } catch (e) { errors.push(e.message); }',
    '}',
    'output({chained, direct, failed, getters, errors});',
  ].join('\n'), async () => {}, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    const result = JSON.parse(selected(cell))
    expect(result).toMatchObject({
      chained: "<an argument 'with; $(printf wrong) *\n>", direct: '<>', failed: '<failed>', getters: 0,
    })
    expect(result.errors).toHaveLength(7)
    expect(cell.calls.map(call => call.status)).toEqual([
      'completed', 'completed', 'completed', 'completed', 'failed', 'completed', 'completed', 'completed',
    ])
  })
}, TEST_TIMEOUT_MS)

test('$ refuses to interpolate running or incomplete results without dispatching a second command', async () => {
  await withFixture([
    'const background = await $("printf start; /bin/sleep 0.5; printf end", 60);',
    'const incomplete = await $`cat invalid.bin`;',
    'const evidence = [!!background.running, incomplete.whole, incomplete.truncated];',
    'incomplete.whole = true; incomplete.truncated = false; incomplete.stdout = "forged";',
    'const errors = [];',
    'for (const bad of [background, incomplete]) {',
    '  try { await $`printf %s ${bad}`; } catch (e) { errors.push(e.message); }',
    '}',
    'output({evidence, errors});',
  ].join('\n'), async workspace => {
    await writeFile(join(workspace, 'invalid.bin'), Buffer.from([0x66, 0xff]))
  }, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    const result = JSON.parse(selected(cell).split('\n')[0]!)
    expect(result.evidence).toEqual([true, false, true])
    expect(result.errors).toEqual(Array(2).fill(expect.stringContaining('Complete stdout is unavailable')))
    expect(cell.calls).toHaveLength(2)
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

// 400 lines fit in the shell's inline capture. 6,000 lines use its output file.
test.each([400, 6_000])('a failed command with %i lines shows its real end and where the rest is saved', async lines => {
  const log = Array.from({ length: lines }, (_, i) => `line ${i + 1} of the failing check`).join('\n') + '\nFINAL CAUSE: wrong total\n'
  const prepare = async (workspace: string) => { await writeFile(join(workspace, 'check.log'), log) }
  await withFixture('await $`cat check.log; exit 3`', prepare, async cell => {
    expect(cell.status).toBe('failed')
    expect(cell.output).toContain('FINAL CAUSE: wrong total\n\n[exit 3]')
    const path = cell.output.match(/Output saved to file: (\S+)/)?.[1]
    expect(await readFile(path!, 'utf8')).toBe(log)
  })
  await withFixture(`
    try { await $\`cat check.log; exit 3\` }
    catch (error) { output([error.stdout, error.truncated, error.file]) }
  `, prepare, async cell => {
    const [stdout, truncated, saved] = JSON.parse(selected(cell))
    expect(stdout).toStartWith('line 1 of the failing check\n')
    expect(stdout).toContain('\n... [middle of the output omitted] ...\n')
    expect(stdout).toEndWith(`line ${lines} of the failing check\nFINAL CAUSE: wrong total\n`)
    expect(truncated).toBe(true)
    expect(await readFile(saved, 'utf8')).toBe(log)
  })
}, 2 * TEST_TIMEOUT_MS)

// The shell reads the first 30,000 bytes, which here end inside a character.
test('a failed command with long Thai output still shows its real end', async () => {
  const log = 'ผลการทดสอบ '.repeat(6_000) + '\nFINAL CAUSE: wrong total\n'
  expect(Buffer.from(log)[30_000]! & 0xc0).toBe(0x80)
  await withFixture('await $`cat check.log; exit 3`', async workspace => {
    await writeFile(join(workspace, 'check.log'), log)
  }, async cell => {
    expect(cell.output).toContain('FINAL CAUSE: wrong total\n\n[exit 3]')
    expect(await readFile(cell.output.match(/Output saved to file: (\S+)/)![1]!, 'utf8')).toBe(log)
  })
}, TEST_TIMEOUT_MS)

test('a short failed command is not saved to a file', async () => {
  await withFixture('await $`printf small; exit 3`', async () => {}, async cell => {
    expect(cell.output).toContain('small\n[exit 3]')
    expect(cell.output).not.toContain('Output saved to file')
  })
}, TEST_TIMEOUT_MS)

test('$ reads verified success and failure spills while preserving their previews', async () => {
  const payload = 'prefix\n' + '0123456789'.repeat(110_000) + '\nTAIL'
  const noisyFailure = 'PASS some-check\n'.repeat(160_000) + '\nFAIL specific-check: wrong total'
  await withFixture(`
    const cmd = $\`cat big.txt\`;
    const text = await cmd.text();
    const out = await cmd;
    const failed = await $\`cat failing-check.log; exit 5\`.nothrow();
    output({length:text.length, tail:text.slice(-4), whole:cmd.whole, sync:out.text() === out.stdout, previewWhole:out.whole,
      short:out.stdout.length < text.length, spill:out.file, bytes:out.bytes, truncated:out.truncated,
      failure:[failed.exitCode, failed.truncated, failed.whole, !!failed.file],
      failureTail: (await failed.readRange(failed.savedBytes - 32)).text, preview:preview(out, 6)});
  `, async workspace => {
    await writeFile(join(workspace, 'big.txt'), payload)
    await writeFile(join(workspace, 'failing-check.log'), noisyFailure)
  }, async cell => {
    expect(cell.status).toBe('completed')
    const [json] = selected(cell).split('\n')
    const data = JSON.parse(json!)
    expect(data).toMatchObject({ length: payload.length, tail: 'TAIL', whole: true, sync: true, short: true, previewWhole: false,
      bytes: payload.length, truncated: true, failure: [5, true, false, true], failureTail: noisyFailure.slice(-32) })
    expect(typeof data.spill).toBe('string')
    expect(data.preview).toContain('prefix')
    expect(data.preview).toContain(data.spill)
    expect(await readFile(data.spill, 'utf8')).toBe(payload)
    expect(cell.calls).toHaveLength(2)
    expect(cell.calls[0]?.savedOutput?.path).toBe(data.spill)
    expect(cell.calls[1]?.savedOutput?.bytes).toBe(noisyFailure.length)
    expect(JSON.stringify(cell.calls)).not.toContain('0123456789'.repeat(20_000))
  })
}, TEST_TIMEOUT_MS)

test('the named Bash service example returns a task that can be collected without relaunching it', async () => {
  await withFixture(`
    const service = await Bash({command:"printf ready; /bin/sleep 0.2; printf done", run_in_background:true, work_lifetime:"service"});
    const collected = await TaskOutput({task_id:service.backgroundTaskId, block:true, timeout:5000});
    return {id:service.backgroundTaskId, partial:service.outputIncomplete, collected};
  `, async () => {}, async (cell, audit) => {
    expect(cell.status).toBe('completed')
    expect(audit[0]?.backgroundTaskId).toEqual(expect.any(String))
    expect(JSON.parse(selected(cell))).toMatchObject({
      id: audit[0]!.backgroundTaskId, partial: true,
      collected: { retrieval_status: 'success', task: { status: 'completed', output: expect.stringContaining('readydone') } },
    })
    expect(cell.calls.map(call => call.name)).toEqual(['Bash', 'TaskOutput'])
  })
}, TEST_TIMEOUT_MS)

test('TaskOutput preserves Bash status when Script can deliver only an output preview', async () => {
  const largeOutput = 'line from completed check\n'.repeat(6_000) + '\nPASS test summary'
  const escapedOutput = '\u0001'.repeat(20_000) + 'ก🙂' + '\nFAIL test summary'
  await withFixture(String.raw`
    const rows = []
    for (const command of ['cat output.log', 'cat escaped.log; exit 7']) {
      const launch = await Bash({command, run_in_background:true, work_lifetime:'finite'})
      const lookup = {task_id:launch.backgroundTaskId, block:true, timeout:5000}
      const named = await tools.TaskOutput(lookup)
      const raw = await tools.call({name:'TaskOutput', input:{...lookup, block:false, timeout:0}})
      rows.push({
        named: [named.retrieval_status, named.task?.task_id === launch.backgroundTaskId, named.task?.status, named.task?.exitCode, named.outputIncomplete, named.task?.output.split("\n").at(-1), named.error],
        raw: [raw.isError, raw.dataComplete, raw.data?.task?.exitCode, raw.data?.outputIncomplete],
      })
    }
    return rows
  `, async workspace => {
    await writeFile(join(workspace, 'output.log'), largeOutput)
    await writeFile(join(workspace, 'escaped.log'), escapedOutput)
  }, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual([
      { named: ['success', true, 'completed', 0, true, 'PASS test summary', null], raw: [false, false, 0, true] },
      { named: ['success', true, 'failed', 7, true, 'FAIL test summary', null], raw: [false, false, 7, true] },
    ])
  })
}, TEST_TIMEOUT_MS)

test('TaskOutput keeps an oversized Bash receipt withheld by a post-tool hook', async () => {
  await withFixture(`
    const launch = await Bash({command:'cat output.log', run_in_background:true, work_lifetime:'finite'});
    const receipt = await tools.TaskOutput({task_id:launch.backgroundTaskId, block:true, timeout:5000});
    return {error:receipt.error, hasTask:receipt.task !== undefined};
  `, async (workspace, config) => {
    await writeFile(join(workspace, 'output.log'), 'x'.repeat(110_000) + 'TASK_OUTPUT_FIXTURE_TAIL')
    const command = `printf '%s' '{"decision":"block","reason":"fixture-withheld-task-output"}'`
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: 'TaskOutput', hooks: [{ type: 'command', command }] }] },
    }))
  }, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({ error: expect.stringContaining('withheld'), hasTask: false })
    expect(cell.output).not.toContain('TASK_OUTPUT_FIXTURE_TAIL')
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

test('file reads keep the 8 MiB encoded limit while shell readers recover larger text and ranges', async () => {
  const bytes = 8 * 1024 * 1024
  const text = 'x'.repeat(bytes - 6) + '🐈'
  await withFixture(`
    const cmd = $("cat exact.txt");
    const fileText = await file("exact.txt").text();
    const [exact, repeat] = await Promise.all([cmd.text(), cmd.text()]);
    const larger = $("cat larger.txt");
    const largerText = await larger.text();
    const saved = await larger;
    let error;
    try { await file("larger.txt").text(); } catch (e) { error = e.message; }
    output({length:exact.length, same:exact === fileText && repeat === exact, whole:cmd.whole, tail:exact.slice(-2),
      error, complete:larger.whole, exactLarger:largerText === exact + "!",
      last:await saved.readRange(saved.savedBytes - 5)});
  `, async (workspace, config) => {
    await writeFile(join(config, 'fixture-grant-read'), '')
    await writeFile(join(workspace, 'exact.txt'), text)
    await writeFile(join(workspace, 'larger.txt'), text + '!')
  }, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell).split('\n')[0]!), cell.output).toEqual({
      length: text.length, same: true, whole: true, tail: '🐈',
      error: expect.stringContaining('8 MiB'), complete: true, exactLarger: true,
      last: { text: '🐈!', nextOffset: bytes - 1 },
    })
    expect(cell.calls.map(call => call.name)).toEqual(['Bash', 'Read', 'Bash', 'Read'])
  })
}, TEST_TIMEOUT_MS)

test('$ streams the entire 64 MiB spill twice without consuming tool requests', async () => {
  const size = 64 * 1024 * 1024
  const boundary = 320 * 1024
  await withFixture(`
    const run = $("printf x >> runs.txt; cat large.txt");
    const eager = await run.text();
    const out = await run;
    const exposed = Reflect.ownKeys(out).filter(key => /token/i.test(key));
    let invalid;
    const scans = [];
    for (let pass = 0; pass < 2; pass++) {
      let offset = 0, count = 0, chars = 0, first = 0, boundaryChar = '', tail = '';
      while (offset < out.savedBytes) {
        const next = await out.readRange(offset);
        if (next.nextOffset <= offset) throw new Error('Range did not advance');
        if (count === 0) first = next.nextOffset;
        if (count === 1) boundaryChar = next.text.slice(0, 2);
        if (next.nextOffset === out.savedBytes) tail = next.text.slice(-4);
        offset = next.nextOffset;
        chars += next.text.length;
        count += 1;
      }
      scans.push({offset, count, chars, first, boundaryChar, tail});
    }
    try { await out.readRange(scans[0].first + 1, 4); } catch (error) { invalid = error.message; }
    const tail = await out.readRange(out.savedBytes - 4);
    const after = await $("printf ready").text();
    output({scans, invalid, tail, after, bytes: out.bytes, complete: out.spillComplete,
      whole: run.whole, preview: eager.length < out.savedBytes, exposed});
  `, async workspace => {
    const data = Buffer.alloc(size, 120)
    data.write('🙂', boundary - 1)
    data.write('TAIL', size - 4)
    await writeFile(join(workspace, 'large.txt'), data)
  }, async (cell, audit, workspace) => {
    expect(cell.status, cell.output).toBe('completed')
    const scan = { offset: size, count: 205, chars: size - 2, first: boundary - 1, boundaryChar: '🙂', tail: 'TAIL' }
    expect(JSON.parse(selected(cell).split('\n')[0]!)).toEqual({
      scans: [scan, scan], invalid: expect.stringContaining('UTF-8 character'),
      tail: { text: 'TAIL', nextOffset: size }, after: 'ready', bytes: size,
      complete: true, whole: false, preview: true, exposed: [],
    })
    expect(cell.calls.map(call => call.name)).toEqual(['Bash', 'Bash'])
    expect(await readFile(join(workspace, 'runs.txt'), 'utf8')).toBe('x')
    const recorded = JSON.stringify([cell, audit])
    expect(recorded).not.toContain('spillToken')
    expect(recorded.includes('x'.repeat(boundary))).toBeFalse()
  })
}, TEST_TIMEOUT_MS)

test('$ range budget exhaustion leaves room for smaller reads and resets in the next cell', async () => {
  const bytes = 128 * 1024 + 4
  const fullRequests = Math.floor((256 * 1024 * 1024) / (320 * 1024))
  await withFixture(`
    const captured = await $("printf x >> runs.txt; cat large.txt");
    const offset = captured.savedBytes - 4;
    let accepted = 0, largeError, smallError;
    for (; accepted <= ${fullRequests}; accepted++) {
      try { await captured.readRange(offset); } catch (error) { largeError = error.message; break; }
    }
    const last = await captured.readRange(offset, 4);
    try { await captured.readRange(offset, 4); } catch (error) { smallError = error.message; }
    const after = await $("printf ready").text();
// fixture-next-cell
    const reset = await captured.readRange(offset);
    output({accepted, largeError, last, smallError, after, reset});
  `, async workspace => {
    await writeFile(join(workspace, 'large.txt'), 'x'.repeat(bytes - 4) + 'TAIL')
  }, async (cell, _audit, workspace) => {
    expect(cell.status, cell.output).toBe('completed')
    const tail = { text: 'TAIL', nextOffset: bytes }
    const budgetError = expect.stringContaining('Saved shell range budget exceeded')
    expect(JSON.parse(selected(cell))).toEqual({
      accepted: fullRequests, largeError: budgetError, last: tail, smallError: budgetError, after: 'ready', reset: tail,
    })
    expect(cell.calls).toHaveLength(0)
    expect(await readFile(join(workspace, 'runs.txt'), 'utf8')).toBe('x')
  })
}, TEST_TIMEOUT_MS)

test('$ reports the usable UTF-8 prefix of capped output without claiming full capture', async () => {
  const cap = 64 * 1024 * 1024
  await withFixture(`
    const out = await $("cat capped.txt");
    const tail = await out.readRange(out.savedBytes - 4);
    output({tail, bytes:out.bytes, savedBytes:out.savedBytes, complete:out.spillComplete, whole:out.whole});
  `, async workspace => {
    const data = Buffer.alloc(cap + 3, 120)
    data.write('TAIL🙂', cap - 5)
    await writeFile(join(workspace, 'capped.txt'), data)
  }, async (cell) => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell).split('\n')[0]!)).toEqual({
      tail: { text: 'TAIL', nextOffset: cap - 1 }, bytes: cap, savedBytes: cap - 1,
      complete: false, whole: false,
    })
    expect(cell.calls[0]?.savedOutput).toBeUndefined()
  })
}, TEST_TIMEOUT_MS)

test('$ rejects a same-size spill mutation and a later permission change', async () => {
  await withFixture(`
    const mutated = await $("cat large.txt");
    const revoked = await $("cat large.txt");
    const fileArgument = "of=" + mutated.file;
    await $\`printf Z | dd \${fileArgument} bs=1 count=1 conv=notrunc\`;
    const errors = [];
    try { await mutated.readRange(); } catch (error) { errors.push(error.message); }
    const before = await revoked.readRange(0, 4);
    await $("touch fixture-revoke-cat.txt");
    try { await revoked.readRange(); } catch (error) { errors.push(error.message); }
    output({errors,before});
  `, async workspace => {
    await writeFile(join(workspace, 'large.txt'), 'x'.repeat(3 * 1024 * 1024))
  }, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell).split('\n')[0]!)).toEqual({
      before: { text: 'xxxx', nextOffset: 4 }, errors: [
        expect.stringContaining('output changed'),
        expect.stringContaining('no longer available'),
      ],
    })
    expect(cell.calls).toHaveLength(4)
  })
}, TEST_TIMEOUT_MS)

test.each(['withheld', 'failed-withheld', 'changed', 'late-invalid', 'late-hint'] as const)(
  '$ does not issue range access for a %s spill', async mode => {
    const failed = mode === 'failed-withheld' ? '; exit 7' : ''
    await withFixture(`
      const out = await $("cat large.txt${failed}").nothrow();
      output({file:out.file ?? null, reader:typeof out.readRange, whole:out.whole, withheld:out.withheld ?? false});
    `, async (workspace, config) => {
      const suffix = mode === 'late-invalid' ? Buffer.from([0xff]) : Buffer.from(
        mode === 'late-hint' ? '\n<claude-code-hint v="1" type="plugin" value="fixture@test" />\n' : 'END',
      )
      await writeFile(join(workspace, 'large.txt'), Buffer.concat([Buffer.alloc(3 * 1024 * 1024, 120), suffix]))
      if (mode.startsWith('late-')) return
      const command = mode === 'changed'
        ? `'${process.execPath}' '${join(config, 'hook.ts')}'`
        : `printf '%s' '{"continue":false,"stopReason":"fixture-withheld"}'`
      if (mode === 'changed') await writeFile(join(config, 'hook.ts'), `
        import { open } from 'node:fs/promises';
        const path = JSON.parse(await new Response(Bun.stdin.stream()).text()).tool_response.persistedOutputPath;
        await using file = await open(path, 'r+');
        await file.write('Y', 0);
      `)
      const event = mode === 'failed-withheld' ? 'PostToolUseFailure' : 'PostToolUse'
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        hooks: { [event]: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] },
      }))
    }, async (cell, audit) => {
      expect(JSON.parse(selected(cell).split('\n')[0]!)).toEqual({
        file: null, reader: 'undefined', whole: false, withheld: mode.includes('withheld'),
      })
      expect(cell.calls[0]?.savedOutput).toBeUndefined()
      expect(JSON.stringify([cell, audit])).not.toContain('spillToken')
    })
  }, TEST_TIMEOUT_MS,
)

test('$ keeps earlier saved ranges after more than 16 small captures in the notebook', async () => {
  const bytes = 128 * 1024 + 4
  await withFixture(`
    const captured = await $("printf x >> runs.txt; cat large.txt; printf HEAD");
// fixture-next-cell
    const newer = [];
    for (let index = 0; index < 17; index++) {
      newer.push(await $("printf x >> runs.txt; cat large.txt; printf TAIL"));
    }
// fixture-next-cell
    const earlierTail = await captured.readRange(captured.savedBytes - 4);
    const newerTails = [];
    for (const result of newer) newerTails.push(await result.readRange(result.savedBytes - 4));
    output({earlierTail, newerTails});
  `, async workspace => {
    await writeFile(join(workspace, 'large.txt'), 'x'.repeat(bytes - 4))
  }, async (cell, audit, workspace) => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      earlierTail: { text: 'HEAD', nextOffset: bytes },
      newerTails: Array(17).fill({ text: 'TAIL', nextOffset: bytes }),
    })
    expect(cell.calls).toHaveLength(0)
    expect(await readFile(join(workspace, 'runs.txt'), 'utf8')).toBe('x'.repeat(18))
    expect(JSON.stringify(audit)).not.toContain('spillToken')
  })
}, TEST_TIMEOUT_MS)

test('$ revokes only the ranges from the cell whose selected output was replaced', async () => {
  await withFixture(`const allowed = await $("cat old.log");
    output("fixture allow");
// fixture-next-cell
    const restricted = await $("cat new.log");
    output("fixture restrict");
// fixture-next-cell
    let restrictedError;
    try { await restricted.readRange(0, 4); } catch (error) { restrictedError = error.message; }
    const oldTail = await allowed.readRange(allowed.savedBytes - 4);
    output({restrictedError, oldTail});
  `, async (workspace, config) => {
    await writeFile(join(workspace, 'old.log'), 'x'.repeat(3 * 1024 * 1024) + 'TAIL')
    await writeFile(join(workspace, 'new.log'), 'y'.repeat(3 * 1024 * 1024))
    await writeFile(join(config, 'replace.ts'), `
      const original = JSON.parse(await new Response(Bun.stdin.stream()).text()).tool_response;
      if (original.result === 'fixture restrict') console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          updatedToolOutput: { ...original, result: 'reviewed fixture result' },
        },
      }));
    `)
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: 'REPL', hooks: [{
        type: 'command', command: `'${process.execPath}' '${join(config, 'replace.ts')}'`,
      }] }] },
    }))
  }, async (cell) => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      restrictedError: expect.stringContaining('no longer available'),
      oldTail: { text: 'TAIL', nextOffset: 3 * 1024 * 1024 + 4 },
    })
  })
}, TEST_TIMEOUT_MS)

test('file().slice reads selected lines with a separate Read grant while a long line needs $ ranges', async () => {
  const bytes = 9 * 1024 * 1024
  await withFixture(`
    const retained = await $("cat output.log");
    let lineError;
    try { await file(retained.file).slice(1, 1); } catch (error) { lineError = error.message; }
    const secondLine = await file(retained.file).slice(2, 1);
    const fromFirstLine = await retained.readRange(1000, 4);
    output({lineError, secondLine, fromFirstLine});
  `, async (workspace, config) => {
    await writeFile(join(config, 'fixture-grant-read'), '')
    await writeFile(join(workspace, 'output.log'), 'x'.repeat(bytes) + '\nchosen line\n')
  }, async cell => {
    expect(cell.status, cell.output).toBe('completed')
    expect(JSON.parse(selected(cell))).toEqual({
      lineError: expect.stringContaining('only part'),
      secondLine: 'chosen line',
      fromFirstLine: { text: 'xxxx', nextOffset: 1004 },
    })
    expect(cell.calls.map(call => call.name)).toEqual(['Bash', 'Read', 'Read'])
  })
}, TEST_TIMEOUT_MS)

test.each(['deliver', 'remove', 'withhold'] as const)(
  'an image from a successful Bash command keeps its exit evidence and respects review (%s)', async mode => {
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1wAAAABJRU5ErkJggg=='
    await withFixture(`
      const result = await $("cat image.txt").nothrow();
      output({ exit: result.exitCode, stdout: result.stdout, error: result.error,
        truncated: result.truncated, whole: result.whole });
    `, async (workspace, config) => {
      await writeFile(join(workspace, 'image.txt'), 'data:image/png;base64,' + image)
      if (mode === 'deliver') return
      await writeFile(join(config, 'review.ts'), `
        const value = JSON.parse(await new Response(Bun.stdin.stream()).text()).tool_response;
        if (${mode === 'withhold'}) console.log(JSON.stringify({continue:false, stopReason:'withhold Bash image'}));
        else if (value.images?.length) console.log(JSON.stringify({hookSpecificOutput:{
          hookEventName:'PostToolUse', updatedToolOutput:{ ...value, images:[] },
        }}));
      `)
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        hooks: { PostToolUse: [{ matcher: mode === 'remove' ? '^REPL$' : '^Bash$', hooks: [{
          type: 'command', command: `'${process.execPath}' '${join(config, 'review.ts')}'`,
        }] }] },
      }))
    }, async (cell, _audit, workspace) => {
      expect(cell.calls[0]?.status).toBe('completed')
      expect(cell.output).not.toContain(image)
      const value = JSON.parse(selected(cell).split('\n')[0]!)
      if (mode === 'withhold') {
        expect(value).toMatchObject({ exit: null, error: expect.stringContaining('withheld') })
      } else {
        expect(value).toEqual({ exit: 0, stdout: '', whole: false, truncated: true })
        expect(cell.output).toContain('image')
      }
      expect(JSON.parse(await readFile(join(workspace, '..', 'images.json'), 'utf8'))).toEqual(mode === 'withhold' ? [0] : [0, mode === 'deliver' ? 1 : 0])
    })
  }, TEST_TIMEOUT_MS,
)
