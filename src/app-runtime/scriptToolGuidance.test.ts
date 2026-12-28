import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type RequestEvidence = {
  tools: string[]
  scriptDescription: string
  scriptGuidance?: string
  prompt: string
  resumePrompt?: string
  scriptAgentResult?: unknown[]
}

for (const provider of ['claude', 'gpt'] as const) {
  test(`${provider} request describes the actual Script tool surface in fresh and reopened sessions`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'script-guidance-')))
    const workspace = join(root, 'workspace')
    const config = join(root, 'config')
    try {
      await Promise.all([mkdir(workspace), mkdir(config)])
      const evidence: Record<string, RequestEvidence> = {}
      for (const phase of ['fresh', 'reopened', 'legacy'] as const) {
        const child = Bun.spawn([
          process.execPath, '--feature=CODE_MODE',
          new URL('./scriptToolGuidance.fixture.ts', import.meta.url).pathname,
          phase,
        ], {
          cwd: workspace, stdout: 'pipe', stderr: 'pipe',
          env: {
            PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin',
            HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config,
            ANTHROPIC_API_KEY: 'synthetic-fixture-key', ANTHROPIC_BASE_URL: 'https://script-guidance.invalid',
            CLAUDE_CODE_USE_OPENAI: provider === 'gpt' ? '1' : '0',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
            ENABLE_TOOL_SEARCH: 'false',
          },
        })
        const timer = setTimeout(() => child.kill(), 30_000)
        const [code, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]).finally(() => clearTimeout(timer))
        if (code !== 0) throw new Error(`Script guidance fixture (${phase}) failed (${code}): ${stderr}\n${stdout}`)
        evidence[phase] = JSON.parse(stdout) as RequestEvidence
      }

      const directTools = ['Read', 'Bash', 'Edit', 'apply_patch']
      const legacyTools = ['Bash', provider === 'gpt' ? 'apply_patch' : 'Edit', 'Read'].sort()
      for (const phase of ['fresh', 'reopened', 'legacy'] as const) {
        expect(evidence[phase]!.tools.includes('REPL')).toBe(phase !== 'legacy')
        expect(evidence[phase]!.tools).toContain('Agent')
        expect(evidence[phase]!.prompt.includes(provider === 'gpt'
          ? 'Work directly unless delegation has a concrete benefit'
          : 'Use the Agent tool when the task clearly benefits from delegation.')).toBe(true)
        expect(evidence[phase]!.resumePrompt).toContain('Start a fresh Agent')
        expect(evidence[phase]!.resumePrompt).toContain('if context is stale, irrelevant or too large')
        expect(evidence[phase]!.tools.filter(name => directTools.includes(name)).sort())
          .toEqual(phase === 'legacy' ? legacyTools : [])
      }
      expect(evidence.legacy!.scriptGuidance).toBeUndefined()
      expect(evidence.legacy!.scriptDescription).toBeUndefined()
      expect(evidence.legacy!.prompt).not.toContain('REPL')
      expect(evidence.legacy!.prompt).not.toContain('persistent programming environment')
      if (provider === 'gpt') expect(evidence.legacy!.prompt).toContain('Issue independent tool calls together')
      if (provider === 'claude') {
        expect(evidence.legacy!.prompt.includes('Bash: shell commands.')).toBe(true)
        expect(evidence.legacy!.prompt.includes('make all independent tool calls in parallel')).toBe(true)
      }
      const scriptPhases = ['fresh', 'reopened'] as const
      expect(scriptPhases.filter(phase => evidence[phase]!.scriptGuidance?.includes('direct coding tools remain available')))
        .toEqual([])
      for (const phase of scriptPhases) {
        expect(evidence[phase]!.scriptDescription.toLowerCase()).not.toContain('direct coding tools remain available')
        expect(evidence[phase]!.prompt).not.toContain('Discover Agent through REPL')
        expect(evidence[phase]!.scriptGuidance).toContain('Use REPL for granted file and shell operations.')
      }
      if (provider === 'claude') {
        const serializedResult = JSON.stringify(evidence.fresh!.scriptAgentResult)
        expect(serializedResult).toContain("Agent: Agent type 'fixture-absent' not found")
        expect(serializedResult).toContain("Task: Agent type 'fixture-absent' not found")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 95_000)
}
