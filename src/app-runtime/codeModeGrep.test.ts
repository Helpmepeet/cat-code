import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const scopedInstructions of [false, true]) {
  test(scopedInstructions ? 'Scoped Grep delivers new instructions without stopping the queued write' : 'Script overlaps cwd Grep within the cap and drains before scoped Grep and Write', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-grep-')))
    const workspace = join(root, 'workspace')
    try {
      await mkdir(workspace)
      await mkdir(join(root, 'config'))
      const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModeGrep.fixture.ts', import.meta.url).pathname], {
        cwd: workspace, stdout: 'pipe', stderr: 'pipe',
        env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
          CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
          ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
          CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCOPED_INSTRUCTIONS: scopedInstructions ? '1' : '0', CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: '2' },
      })
      const timer = setTimeout(() => child.kill(), 25_000)
      const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).finally(() => clearTimeout(timer))
      if (exit !== 0) throw new Error(`Grep fixture failed (${exit}): ${stderr}\n${stdout}`)
      const { trace, peak, transcript, requests } = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
      const result = transcript.find((message: any) => message.toolUseResult?.kind === 'code-mode')?.toolUseResult
      if (scopedInstructions) {
        expect(trace).toEqual(['start:first:nested', 'end:first:nested'])
        expect(result).toMatchObject({ status: 'completed', calls: [{ name: 'Grep', status: 'completed' }, { name: 'Write', status: 'completed' }] })
        expect(JSON.stringify(requests[0])).not.toContain('GREP-NESTED-INSTRUCTION')
        expect(JSON.stringify(requests[1]).split('GREP-NESTED-INSTRUCTION')).toHaveLength(2)
      } else {
        expect(peak).toBe(2)
        expect(trace.slice(0, 2)).toEqual(['start:first', 'start:second'])
        expect(trace.indexOf('start:third')).toBeGreaterThan(2)
        expect(trace.slice(-4)).toEqual(['start:first:nested', 'end:first:nested', 'start:after-write-marker', 'end:after-write-marker'])
        expect(result?.status).toBe('completed')
        expect(result.calls.map((call: any) => [call.name, call.status])).toEqual([
          ['Grep', 'completed'], ['Grep', 'completed'], ['Grep', 'completed'], ['Grep', 'completed'], ['Write', 'completed'], ['Grep', 'completed'],
        ])
        expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0]).at(-1)).toEqual(['created.txt'])
      }
      expect(await readFile(join(workspace, 'created.txt'), 'utf8')).toBe('after-write-marker')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
}
