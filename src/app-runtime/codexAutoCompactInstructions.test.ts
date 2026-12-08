import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

type Evidence = {
  requests: Array<{
    input: Array<{ type: string; call_id?: string }>
  }>
  runningTaskId?: string
  result: { type: string; subtype: string; result?: string }
}

async function runFixture(scenario: 'instructions' | 'shell'): Promise<Evidence> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-autocompact-')))
  try {
    await Promise.all([mkdir(join(root, 'config')), mkdir(join(root, 'workspace'))])
    const fixture = fileURLToPath(new URL('./codexAutoCompactInstructions.fixture.ts', import.meta.url))
    const child = Bun.spawn([process.execPath, fixture, scenario], {
      cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        CLAUDE_CODE_USE_OPENAI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65',
        CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '95000', DISABLE_CLAUDE_CODE_SM_COMPACT: '1',
        ENABLE_TOOL_SEARCH: 'false',
      },
    })
    const timer = setTimeout(() => child.kill(), 15_000)
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (code !== 0) throw new Error(`Codex auto-compaction fixture failed (${code})\n${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as Evidence
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('the first ordinary Codex HTTP request after automatic compaction uses updated project instructions', async () => {
  const { requests, result } = await runFixture('instructions')
  expect(result).toMatchObject({ type: 'result', subtype: 'success', result: 'Read finished in the original turn.' })
  expect(requests).toHaveLength(3)

  const [initial, compacting, resumed] = requests
  const oldRule = 'RULE_VERSION_BEFORE_COMPACT_C31'
  const newRule = 'RULE_VERSION_AFTER_COMPACT_D42'
  expect(JSON.stringify(initial)).toContain(oldRule)
  expect(JSON.stringify(initial)).not.toContain(newRule)
  expect(JSON.stringify(compacting)).toContain('CRITICAL: Respond with TEXT ONLY.')
  expect(compacting?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'read-call' }))

  const resumedWire = JSON.stringify(resumed)
  expect(resumedWire).toContain('Isolated model-generated auto-compaction summary.')
  expect(resumedWire).not.toContain('CRITICAL: Respond with TEXT ONLY.')
  expect(resumedWire).toContain(newRule)
  expect(resumedWire).not.toContain(oldRule)
}, 20_000)

test('after automatic compaction the model can retrieve the original running background shell', async () => {
  const { requests, runningTaskId, result } = await runFixture('shell')
  const [, compacting, resumed, afterJoin] = requests

  expect(runningTaskId).toBeDefined()
  expect(compacting?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'bash-start' }))
  const resumedWire = JSON.stringify(resumed)
  expect(resumedWire).toContain('Isolated model-generated auto-compaction summary.')
  expect(resumedWire).toContain(runningTaskId!)
  expect(resumedWire).toContain('Run the isolated compatibility check')
  expect(resumedWire).not.toContain('bash-start')
  expect(requests).toHaveLength(4)
  const shellResult = afterJoin?.input.find(item => item.type === 'function_call_output' && item.call_id === 'bash-join')
  expect(JSON.stringify(shellResult)).toContain('ORIGINAL_SHELL_OUTPUT')
  expect(JSON.stringify(shellResult)).toContain('<exit_code>19</exit_code>')
  expect(result).toMatchObject({ type: 'result', subtype: 'success' })
}, 20_000)
