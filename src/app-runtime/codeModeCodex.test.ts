import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Declaration = { name?: string }
type RequestBody = {
  model: string
  tools: Declaration[]
  input: { type: string; tools?: Declaration[]; call_id?: string; output?: string; name?: string }[]
}

async function run(root: string, sessionId: string, phase: 'fresh' | 'reopened' | 'legacy') {
  const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModeCodex.fixture.ts', import.meta.url).pathname, '--debug-to-stderr'], {
    cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
    env: {
      PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
      CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
      CLAUDE_CODE_USE_OPENAI: '1', ENABLE_TOOL_SEARCH: 'true',
      ANTHROPIC_API_KEY: 'fixture-system-init-key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      CODE_MODE_CODEX_ROOT: root, CODE_MODE_CODEX_SESSION: sessionId, CODE_MODE_CODEX_PHASE: phase,
    },
  })
  const timer = setTimeout(() => child.kill(), 15_000)
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (code !== 0) throw new Error(`Codex fixture (${phase}) failed (${code}): ${stderr}\n${stdout}`)
  } finally { clearTimeout(timer) }
  return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as RequestBody[]
}

const topLevel = (body: RequestBody) => body.tools.map(tool => tool.name)
const additional = (body: RequestBody) => body.input
  .filter(item => item.type === 'additional_tools')
  .flatMap(item => item.tools?.map(tool => tool.name) ?? [])

test('final Codex requests hide direct coding tools in fresh and reopened Code Mode but keep them in legacy', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-codex-')))
  try {
    await mkdir(join(root, 'config'))
    await mkdir(join(root, 'workspace'))
    const chat = crypto.randomUUID()
    const deferredName = 'mcp__fixture__lookup'
    for (const phase of ['fresh', 'reopened', 'legacy'] as const) {
      const requests = await run(root, phase === 'legacy' ? crypto.randomUUID() : chat, phase)
      expect(requests).toHaveLength(phase === 'fresh' ? 3 : 2)
      for (const body of requests) {
        expect(topLevel(body).includes('REPL')).toBe(phase !== 'legacy')
        expect(additional(body)).not.toContain('REPL')
        const context = JSON.stringify(body.input)
        expect(context.split('connecting-codex')).toHaveLength(phase === 'legacy' ? 1 : 2)
        expect(context).not.toContain('unused-private-command')
        expect(topLevel(body)).not.toContain(deferredName)
        for (const name of ['Read', 'Write']) {
          if (phase === 'legacy') expect(topLevel(body)).toContain(name)
          else expect(topLevel(body)).not.toContain(name)
          expect(additional(body)).not.toContain(name)
        }
      }
      expect(requests.map(additional)).toEqual(phase === 'fresh' ? [[], [deferredName], [deferredName]]
        : phase === 'reopened' ? [[deferredName], [deferredName]] : [[], []])
      if (phase === 'reopened') {
        expect(requests[0]!.input).toContainEqual(expect.objectContaining({
          type: 'function_call_output', call_id: 'call_fresh_1',
        }))
      }
      const index = phase === 'fresh' ? 1 : 0
      expect(requests.at(-1)!.input).toContainEqual(expect.objectContaining({
        type: 'function_call', call_id: `call_${phase}_${index}`, name: phase === 'legacy' ? 'Write' : 'REPL',
      }))
      expect(requests.at(-1)!.input).toContainEqual(expect.objectContaining({
        type: 'function_call_output', call_id: `call_${phase}_${index}`,
      }))
      expect(await readFile(join(root, 'workspace', `${phase}.txt`), 'utf8')).toBe(`written by ${phase}\n`)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
}, 50_000)
