import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeModeCall } from '../tools/REPLTool/codeModeDispatch.js'

test('$ runs quoted file redirects through Bash and honors PreToolUse denial', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-shell-redirects-')))
  const config = join(root, 'config')
  const workspace = join(root, 'workspace')
  const input = "input 'quotes; space.txt"
  const output = "output 'quotes; space.txt"
  const source = [
    `const source = ${JSON.stringify(input)};`,
    `const target = ${JSON.stringify(output)};`,
    'const input = await $`cat < ${source}`.text();',
    'await $`printf %s ${input} >${target}`;',
    'await $`printf %s +more >> ${target}`;',
    'const result = await $`cat < ${target}`.text();',
    'const grouped = await $`(printf %s ${result}; (printf %s ${":group"}))`.text();',
    'output({ input, result, grouped });',
    '// fixture-next-cell',
    'const denied = await $`printf refused > ${"hook-denied.txt"}`.nothrow();',
    'output({ denied: denied.error });',
    '// fixture-next-cell',
    'const loop = await $`for f in ${["hook-denied.txt"]}; do printf refused > "$f"; done`.nothrow();',
    'output({ denied: loop.error });',
  ].join('\n')

  try {
    await mkdir(config)
    await mkdir(workspace)
    await writeFile(join(workspace, input), 'file contents')
    const script = join(config, 'pre-tool.ts')
    const commands = join(config, 'commands.jsonl')
    await writeFile(script, `
      import { appendFile } from 'node:fs/promises';
      const event = JSON.parse(await Bun.stdin.text());
      await appendFile(${JSON.stringify(commands)}, JSON.stringify(event.tool_input.command) + '\\n');
      if (event.tool_input.command.includes('hook-denied.txt')) {
        console.log(JSON.stringify({ hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'fixture hook denial',
        } }));
      }
    `)
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `'${process.execPath}' '${script}'` }] }] },
    }))
    const child = Bun.spawn([
      process.execPath, '--feature=CODE_MODE', new URL('./codeModeShellText.fixture.ts', import.meta.url).pathname,
    ], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin',
        HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config,
        ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_SHELL_TEST_ROOT: root, CODE_MODE_SHELL_TEST_SOURCE: source,
      },
    })
    const timer = setTimeout(() => child.kill(), 50_000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (exit !== 0) throw new Error(`Shell redirects fixture failed (${exit}): ${stderr}\n${stdout}`)
    const transcript = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as {
      toolUseResult?: { kind?: string; status: string; output: string; calls: CodeModeCall[] }
    }[]
    const cells = transcript.flatMap(message =>
      message.toolUseResult?.kind === 'code-mode' ? [message.toolUseResult] : [],
    )
    expect(cells).toHaveLength(3)
    const [completed, ...denials] = cells
    expect(completed?.status, completed?.output).toBe('completed')
    expect(JSON.parse(completed!.output.split('\n\n[Code Mode]')[0]!)).toEqual({
      input: 'file contents',
      result: 'file contents+more',
      grouped: 'file contents+more:group',
    })
    expect(await readFile(join(workspace, output), 'utf8')).toBe('file contents+more')
    expect(completed!.calls.map(call => call.status)).toEqual(Array(5).fill('completed'))
    const hookCommands = (await readFile(commands, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
    expect(hookCommands.slice(0, 5)).toEqual(completed!.calls.map(call => (call.input as { command: string }).command))
    expect(hookCommands.slice(0, 5)).toEqual([
      "cat < 'input '\\''quotes; space.txt'",
      "printf %s 'file contents' >'output '\\''quotes; space.txt'",
      "printf %s +more >> 'output '\\''quotes; space.txt'",
      "cat < 'output '\\''quotes; space.txt'",
      "(printf %s 'file contents+more'; (printf %s ':group'))",
    ])
    expect(hookCommands.slice(5)).toEqual([
      "printf refused > 'hook-denied.txt'",
      `for f in 'hook-denied.txt'; do printf refused > "$f"; done`,
    ])
    for (const denied of denials) {
      expect(denied.calls.map(call => call.status), denied.output).toEqual(['failed'])
      expect(denied.output).toContain('Blocked by permissions. PreToolUse:Bash hook error: fixture hook denial')
      expect(JSON.parse(denied.output.split('\n\n[Code Mode]')[0]!)).toMatchObject({
        denied: expect.stringContaining('withheld by a tool hook'),
      })
    }
    expect(await Bun.file(join(workspace, 'hook-denied.txt')).exists()).toBeFalse()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 55_000)
