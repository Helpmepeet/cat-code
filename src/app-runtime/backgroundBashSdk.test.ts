import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

const cases = [
  { strategy: 'detached', exitCode: 0 },
  { strategy: 'detached', exitCode: 19 },
  { strategy: 'wait', exitCode: 19 },
] as const

for (const { strategy, exitCode } of cases) {
  test.skipIf(process.platform === 'win32')(`headless stream closes the background Bash task once (${strategy}, exit ${exitCode})`, async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'background-bash-sdk-')))
    const config = join(home, 'config')
    const workspace = join(home, 'workspace')
    try {
      await Promise.all([mkdir(config), mkdir(workspace)])
      const child = Bun.spawn([
        process.execPath, new URL('./backgroundBashSdk.fixture.ts', import.meta.url).pathname,
        strategy, String(exitCode),
      ], {
        cwd: workspace, stdout: 'pipe', stderr: 'pipe',
        env: {
          PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
          HOME: home, TMPDIR: home, CLAUDE_CODE_TMPDIR: home, SHELL: '/bin/bash',
          CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config,
          ANTHROPIC_API_KEY: 'isolated-fixture', CLAUDE_CODE_USE_OPENAI: '0',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
          DISABLE_AUTO_COMPACT: '1', ENABLE_TOOL_SEARCH: 'false',
        },
      })
      const timer = setTimeout(() => child.kill(), 20_000)
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]).finally(() => clearTimeout(timer))
      if (code !== 0) throw new Error(`Background Bash fixture failed (${code})\n${stderr}\n${stdout}`)

      const evidence = JSON.parse(await readFile(join(home, 'evidence.json'), 'utf8'))
      const status = exitCode === 0 ? 'completed' : 'failed'
      const summary = exitCode === 0
        ? 'Background command "Run the isolated check" completed (exit code 0)'
        : 'Background command "Run the isolated check" failed with exit code 19'
      expect(evidence.actualExit).toBe(exitCode)
      expect(evidence.notificationText).toContain(summary)
      if (strategy === 'wait') {
        expect(evidence.taskOutput.content).toContain('<exit_code>19</exit_code>')
        expect(evidence.taskOutput.content).toContain('fixture-shell-output')
      } else {
        expect(evidence.taskOutput).toBeUndefined()
      }
      expect(evidence.frames.map((frame: { subtype: string }) => frame.subtype)).toEqual(strategy === 'detached'
        ? ['task_started', 'success', 'task_notification', 'success']
        : ['task_started', 'task_notification', 'success'])
      const [started, finished] = evidence.frames.filter((frame: { type: string }) => frame.type === 'system')
      expect(started.task_id).toBeTruthy()
      expect(finished).toMatchObject({ task_id: started.task_id, status, summary })
      expect(await readFile(finished.output_file, 'utf8')).toBe('fixture-shell-output\n')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }, 25_000)
}
