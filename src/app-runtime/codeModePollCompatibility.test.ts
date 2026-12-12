import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const scenario of ['script', 'input', 'notification', 'quiet', 'quiet-1h', 'completed'] as const) {
  test(`native Poll wakes on ${scenario} and leaves text delivery to QueryEngine`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-poll-test-')))
    const workspace = join(root, 'workspace')
    const config = join(root, 'config')
    try {
      await Promise.all([mkdir(workspace), mkdir(config)])
      const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModePollCompatibility.fixture.ts', import.meta.url).pathname], {
        cwd: workspace, stdout: 'pipe', stderr: 'pipe',
        env: {
          PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
          CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential',
          CLAUDE_CODE_USE_OPENAI: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
          CODE_MODE_POLL_TEST_ROOT: root, CODE_MODE_POLL_TEST_SCENARIO: scenario,
        },
      })
      const timeout = setTimeout(() => child.kill(), 15000)
      try {
        const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
        if (exit !== 0) throw new Error(`Poll fixture failed (${exit}): ${stderr}\n${stdout}`)
      } finally {
        clearTimeout(timeout)
      }
      const {
        requestsBeforeWake, requests, marker, privateText, inputText, notificationText, pollTranscriptResult, quietDelay,
      } = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
      const quiet = scenario === 'quiet' || scenario === 'quiet-1h'
      const priorRequests = scenario === 'script' || quiet ? 1 : 2
      expect(requestsBeforeWake).toBe(scenario === 'completed' ? priorRequests + 1 : priorRequests)
      expect(requests).toHaveLength(priorRequests + 1)
      expect(requests[0].tools.map((tool: { name: string }) => tool.name)).toContain('Poll')
      const messages = requests[priorRequests].messages
      const blocks = messages.flatMap((message: { content: unknown }) => Array.isArray(message.content) ? message.content : [])
      const poll = blocks.find((block: { tool_use_id?: string }) => block.tool_use_id === 'poll-call')
      expect(poll).toBeDefined()
      const result = JSON.parse(poll.content.split('\n\n<system-reminder>')[0])
      const reason = {
        script: 'script_completed', input: 'input', notification: 'notification',
        quiet: 'timeout', 'quiet-1h': 'timeout', completed: 'idle',
      }[scenario]
      expect(result.reason).toBe(reason)
      expect(pollTranscriptResult).toEqual(result)
      expect(JSON.stringify(pollTranscriptResult)).not.toContain(privateText)
      expect(JSON.stringify(pollTranscriptResult)).not.toContain(marker)
      expect(JSON.stringify(pollTranscriptResult)).not.toContain(inputText)
      expect(JSON.stringify(pollTranscriptResult)).not.toContain(notificationText)
      if (quiet) {
        const expectedDelay = scenario === 'quiet-1h' ? 3_590_000 : 290_000
        expect(quietDelay).toBeGreaterThan(expectedDelay - 10_000)
        expect(quietDelay).toBeLessThanOrEqual(expectedDelay)
        expect(JSON.stringify(requests[0].messages).includes('"ttl":"1h"')).toBe(scenario === 'quiet-1h')
        expect(result.pending).toEqual([{
          task_id: expect.any(String), phase: 'executing', cancellation_requested: false,
        }])
        expect(JSON.stringify(messages)).not.toContain(marker)
      } else if (scenario === 'completed') {
        expect(result.pending).toEqual([])
        const foregroundResult = blocks.find((block: { tool_use_id?: string }) => block.tool_use_id === 'finished-script')
        expect(foregroundResult?.content).toContain('finished foreground')
        expect(JSON.stringify(messages)).not.toContain(marker)
      } else {
        const delivered = { script: marker, input: inputText, notification: notificationText }[scenario]
        expect(JSON.stringify(messages).split(delivered)).toHaveLength(2)
      }
      expect(JSON.stringify(messages)).not.toContain(privateText)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 20000)
}
