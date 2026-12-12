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
      const timer = setTimeout(() => child.kill(), 30_000)
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]).finally(() => clearTimeout(timer))
      if (code !== 0) throw new Error(`Script prompt fixture exited with ${code}\n${stderr}\n${stdout}`)
      const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as { requests: CapturedRequest[]; file: string; forbidden: boolean }
      const batching = 'Batch independent operations in one REPL cell to save model turns.'
      const initial = evidence.requests.filter(request => request.phase === 0)
      expect(new Set(initial.map(request => request.role)))
        .toEqual(new Set(['main', 'general-purpose', 'Explore', 'read-script', 'fixed-list']))
      for (const { role, tools: declarations, system } of initial) {
        const tools = declarations.map(tool => tool.name)
        if (role === 'fixed-list') {
          expect(tools).toContain('Read')
          expect(tools).not.toContain('REPL')
          expect(system).not.toContain(batching)
          expect(system).not.toContain('Use REPL')
          continue
        }
        const description = declarations.find(tool => tool.name === 'REPL')?.description ?? ''
        expect(description.length).toBeLessThan(2_750)
        expect(description).toContain('await file(path).text()')
        expect(description).toContain('Child calls run in submission order')
        expect(description).toContain('host-level stops still reject')
        expect(description).toContain('awaited rejection that escapes the cell body')
        expect(description).toContain('Detached promise rejections can go unreported')
        expect(description).toContain('New applicable file instructions arrive on the next model request')
        expect(description).not.toMatch(/bun test|rg -l|Script rejects compound directory changes/)
        expect(description.includes('await sh`command`.text()')).toBe(role !== 'read-script')
        expect(description.includes('stdout and stderr merged')).toBe(role !== 'read-script')
        expect(description.includes('separate arguments outside quotes after a literal command, as in sh`cat ${path}`')).toBe(role !== 'read-script')
        const canEdit = role === 'main' || role === 'general-purpose'
        expect(description.includes('await edit(path, oldText, newText)')).toBe(canEdit && provider === 'claude')
        expect(description.includes('name:"apply_patch"')).toBe(canEdit && provider === 'gpt')
        for (const name of ['Read', 'Bash', 'Write', 'Edit', 'apply_patch']) expect(tools).not.toContain(name)
        expect(system).toContain('Use REPL for granted file and shell operations.')
        expect(system.includes(batching)).toBe(provider === 'gpt')
        expect(system).not.toContain('Issue independent tool calls together in one turn.')
        expect(system).not.toContain('make all independent tool calls in parallel')
        expect(system).not.toContain('Available file tools:')
        expect(system).not.toContain('Bash: shell commands.')
        expect(system).not.toContain('Use Bash with find and grep to locate')
      }
      for (const role of ['Explore', 'read-script']) {
        const followup = JSON.stringify(evidence.requests.find(request => request.role === role && request.phase === 1)?.messages)
        expect(followup).toContain('read-only-fixture-source')
        expect(followup).toContain(role === 'Explore' ? '\\"sh\\":\\"function\\"' : '\\"sh\\":\\"undefined\\"')
        expect(followup).toContain('\\"edit\\":\\"undefined\\"')
        for (const name of ['Write', 'Edit', 'apply_patch']) expect(followup).toContain(`Tool is not available in this execution: ${name}`)
      }
      expect(evidence.file).toBe('read-only-fixture-source')
      expect(evidence.forbidden).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 35_000)
}
