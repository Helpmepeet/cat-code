import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeModeCall } from '../tools/REPLTool/codeModeDispatch.js'

const limit = 64 * 1024 * 1024
const asciiLimit = 60 * 1024 * 1024
const timeout = 50_000

type Cell = { kind: string; status: string; output: string; calls: CodeModeCall[] }

async function runFixture(source: string, tail: string, bytes = limit, fill = '"'): Promise<Cell[]> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'script-large-shell-')))
  const workspace = join(root, 'workspace')
  const config = join(root, 'config')
  try {
    await mkdir(workspace)
    await mkdir(config)
    {
      await using file = await open(join(workspace, 'large.txt'), 'wx')
      const page = Buffer.alloc(256 * 1024, fill)
      const end = bytes - Buffer.byteLength(tail)
      for (let offset = 0; offset < end;) {
        const { bytesWritten } = await file.write(page, 0, Math.min(end - offset, page.length), offset)
        if (!bytesWritten) throw new Error('Failed to create large fixture output')
        offset += bytesWritten
      }
      const suffix = Buffer.from(tail)
      if ((await file.write(suffix, 0, suffix.length, end)).bytesWritten !== suffix.length) {
        throw new Error('Failed to write large fixture suffix')
      }
    }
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
    const timer = setTimeout(() => child.kill(), timeout)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (exit !== 0) throw new Error('Large shell fixture failed (' + exit + '): ' + stderr + '\n' + stdout)
    if (process.env.MEASURE_LARGE_SHELL_TEST === '1') {
      const rss = child.resourceUsage()?.maxRSS
      console.log('Large shell fixture peak RSS:', rss)
    }
    const messages = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as { toolUseResult?: Cell }[]
    return messages.flatMap(({ toolUseResult }) => toolUseResult?.kind === 'code-mode' ? [toolUseResult] : [])
  } finally { await rm(root, { recursive: true, force: true }) }
}

function selected(cell: Cell) {
  expect(cell.status, cell.output).toBe('completed')
  return JSON.parse(cell.output.split('\n')[0]!)
}

test.each([
  ['60 MiB of ASCII', asciiLimit, '"', asciiLimit],
  ['64 MiB of UTF-8 that fits in the guest', limit, 'é', (limit - 4) / 2 + 4],
] as const)('$ eagerly reads %s without putting the text in its audit receipt', async (_name, bytes, fill, length) => {
  const [cell] = await runFixture([
    'const run = $("cat large.txt");',
    'const text = await run.text();',
    'const out = await run;',
    'output([text.length, text[0], text.slice(-4), run.whole, out.whole, out.spillComplete, out.text().length < text.length]);',
  ].join('\n'), 'TAIL', bytes, fill)
  expect(selected(cell!)).toEqual([length, fill, 'TAIL', true, false, true, true])
  expect(cell!.calls.map(call => call.name)).toEqual(['Bash'])
  expect(cell!.calls[0]?.savedOutput?.bytes).toBe(bytes)
  expect(JSON.stringify(cell).length).toBeLessThan(256 * 1024)
}, timeout + 5_000)

test('$ reads a 64 MiB approved spill after the original command and cell settle', async () => {
  const [first, second] = await runFixture([
    'const late = $("cat large.txt");',
    'const out = await late;',
    'output([late.whole, out.savedBytes, out.spillComplete]);',
    '// fixture-next-cell',
    'const text = await late.text();',
    'output([text.length, text.slice(-4), late.whole, out.whole, (await out.readRange(out.savedBytes - 4)).text]);',
  ].join('\n'), 'LATE', limit, 'é')
  expect(selected(first!)).toEqual([false, limit, true])
  expect(selected(second!)).toEqual([(limit - 4) / 2 + 4, 'LATE', true, false, 'LATE'])
  expect(first!.calls.map(call => call.name)).toEqual(['Bash'])
  expect(second!.calls).toHaveLength(0)
}, timeout + 5_000)

test.each([
  ['64 MiB of ASCII', 'TAIL', limit, true, limit - 4],
  ['wide complete spill', '🙂TAIL', limit, true, limit - 4],
  ['spill above the capture cap', 'TAIL!', limit + 1, false, limit - 4],
] as const)('$ returns a recoverable preview for a %s', async (_name, tail, bytes, complete, tailOffset) => {
  const [cell] = await runFixture([
    'const run = $("cat large.txt");',
    'const text = await run.text();',
    'const out = await run;',
    'output([text.length < out.savedBytes, run.whole, out.spillComplete,',
    '  await out.readRange(' + tailOffset + ', 4), await $("printf ready").text()]);',
  ].join('\n'), tail, bytes)
  expect(selected(cell!)).toEqual([true, false, complete, { text: 'TAIL', nextOffset: limit }, 'ready'])
  expect(cell!.calls.map(call => call.name)).toEqual(['Bash', 'Bash'])
}, timeout + 5_000)

test('NUL-containing captures respect live headroom and recover through the verified reader', async () => {
  const bytes = 6 * 1024 * 1024
  const [busy, recovered] = await runFixture([
    'let held = "x".repeat(121 * 1024 * 1024);',
    'const cmd = $("cat large.txt");',
    'const preview = await cmd.text();',
    'output([cmd.whole, preview.length < (await cmd).savedBytes]);',
    '// fixture-next-cell',
    'const retained = held.length; held = "";',
    'const exact = await cmd.text();',
    'output([retained, cmd.whole, exact.length, exact.slice(-5)]);',
  ].join('\n'), '\0TAIL', bytes, 'x')
  expect(selected(busy!)).toEqual([false, true])
  expect(selected(recovered!)).toEqual([121 * 1024 * 1024, true, bytes, '\0TAIL'])
  expect(recovered!.calls).toHaveLength(0)
}, timeout + 5_000)

test('a NUL past the old encoded ceiling reaches the guest intact', async () => {
  const bytes = 9 * 1024 * 1024
  const [cell] = await runFixture([
    'const cmd = $("cat large.txt");',
    'const text = await cmd.text();',
    'output([cmd.whole, text.length, text.slice(-5)]);',
  ].join('\n'), '\0TAIL', bytes, 'x')
  expect(selected(cell!)).toEqual([true, bytes, '\0TAIL'])
}, timeout + 5_000)
