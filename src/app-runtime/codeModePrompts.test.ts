import { expect, test } from 'bun:test'
import { currentCodexRelease } from '../utils/model/configs.js'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type CapturedRequest = {
  role: string
  phase: number
  system: string
  tools: { name: string; description?: string }[]
  messages: unknown[]
}

for (const provider of ['gpt', 'claude']) {
  test(`final ${provider} requests route Script guidance within the actual main and worker grants`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-prompts-')))
    try {
      await Promise.all([mkdir(join(root, 'config')), mkdir(join(root, 'workspace'))])
      const model = provider === 'gpt' ? currentCodexRelease('astra').id : 'claude-sonnet-4-5'
      const child = Bun.spawn([
        process.execPath, '--feature=CODE_MODE', new URL('./codeModePrompts.fixture.ts', import.meta.url).pathname,
      ], {
        cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
        env: {
          PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
          CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
          ANTHROPIC_BASE_URL: 'https://code-mode.invalid', ANTHROPIC_API_KEY: 'fixture-key',
          CLAUDE_CODE_USE_OPENAI: provider === 'gpt' ? '1' : '0', ANTHROPIC_MODEL: model,
          CLAUDE_CODE_SUBAGENT_MODEL: model, ENABLE_TOOL_SEARCH: 'false',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        },
      })
      const timer = setTimeout(() => child.kill(), 20_000)
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]).finally(() => clearTimeout(timer))
      if (code !== 0) throw new Error(`Script prompt fixture exited with ${code}\n${stderr}\n${stdout}`)
      const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as { requests: CapturedRequest[]; file: string; forbidden: boolean }
      const batching = 'Batch independent file and shell calls in one REPL script.'
      for (const role of ['main', 'general-purpose', 'Explore', 'fixed-list']) {
        const first = evidence.requests.find(request => request.role === role && request.phase === 0)
        expect(first).toBeDefined()
        const tools = first!.tools.map(tool => tool.name)
        if (role === 'fixed-list') {
          expect(tools).toContain('Read')
          expect(tools).not.toContain('REPL')
          expect(first!.system).not.toContain(batching)
        } else {
          const script = first!.tools.find(tool => tool.name === 'REPL')
          expect(script?.description).toContain('each independent read its own sh call')
          for (const name of ['Read', 'Bash', 'Write', 'Edit', 'apply_patch']) expect(tools).not.toContain(name)
          expect(first!.system).toContain('Use REPL for file and shell operations.')
          expect(first!.system.includes(batching)).toBe(provider === 'gpt')
          expect(first!.system).not.toContain('Issue independent tool calls together in one turn.')
        }
      }
      const explore = JSON.stringify(evidence.requests.find(request => request.role === 'Explore' && request.phase === 1)?.messages)
      expect(explore).toContain('read-only-fixture-source')
      expect(explore).toContain('\\"sh\\":\\"function\\"')
      for (const name of ['Write', 'Edit', 'apply_patch']) expect(explore).toContain(`Tool is not available in this execution: ${name}`)
      expect(evidence.file).toBe('read-only-fixture-source')
      expect(evidence.forbidden).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 25_000)
}
