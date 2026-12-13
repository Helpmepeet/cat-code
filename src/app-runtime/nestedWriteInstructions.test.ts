import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// An instruction discovered during execution is delivered on the next
// request. A prior Read is how that request can precede the first write.
test.each([
  ['write-first', ['Write', 'Write'], 'USE_SIBLING\n', ['Read', 'Write'], []],
  ['read-first', ['Read'], null, ['Write'], []],
  ['script', ['REPL'], 'USE_RED\n', ['REPL'], [['Write'], ['Read', 'Write']]],
  ['script-read-first', ['REPL'], null, ['REPL'], [['Read'], ['Write']]],
] as const)('%s delivers the rule once on the next request and applies it to the file', async (mode, firstTools, firstContent, nextTools, calls) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nested-write-')))
  const workspace = join(root, 'workspace')
  const config = join(root, 'config')
  const nested = join(workspace, 'nested')
  try {
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(config)])
    await Promise.all([
      writeFile(join(workspace, 'CLAUDE.md'), 'Follow the workspace rules.\n'),
      writeFile(join(nested, 'CLAUDE.md'), 'NESTED_WRITE_CONTENT_RULE: When creating new.txt, write only USE_BLUE.\n'),
      writeFile(join(nested, 'sample.txt'), 'Sample file for the Read control.\n'),
    ])
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', join(import.meta.dir, 'nestedWriteInstructions.fixture.ts')], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config,
        CLAUDE_CODE_USE_OPENAI: '1', ENABLE_TOOL_SEARCH: 'false',
        ANTHROPIC_API_KEY: 'fixture-system-init-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        DISABLE_AUTO_COMPACT: '1', NESTED_WRITE_FIXTURE_ROOT: root, NESTED_WRITE_FIXTURE_MODE: mode,
      },
    })
    const timer = setTimeout(() => child.kill(), 15_000)
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (status !== 0) throw new Error(`Write fixture failed (${status}): ${stderr}\n${stdout}`)

    const { observations, children } = JSON.parse(stdout)
    expect(observations).toEqual([
      { rules: 0, contentOnDisk: null, tools: firstTools },
      { rules: 1, contentOnDisk: firstContent, tools: nextTools },
      { rules: 1, contentOnDisk: 'USE_BLUE\n', tools: [] },
    ])
    expect(children).toEqual(calls.map(names => names.map(name => [name, 'completed'])))
    expect(await readFile(join(nested, 'new.txt'), 'utf8')).toBe('USE_BLUE\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)
