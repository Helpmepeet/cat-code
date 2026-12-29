import { expect, test } from 'bun:test'
import { currentCodexRelease } from '../utils/model/configs.js'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

type CapturedRequest = {
  role: string
  parent?: string
  phase: number
  system: string
  tools: {
    name: string; description?: string
    input_schema?: { properties: Record<string, { description?: string }> }
    parameters?: { properties: Record<string, { description?: string }> }
  }[]
  messages: unknown[]
}

function lastResult(requests: CapturedRequest[], role: string, phase: number): string {
  const message = requests.find(request => request.role === role && request.phase === phase)?.messages.at(-1) as {
    output?: string
    content?: Array<{ type: string; content: string }>
  }
  const result = message?.output ?? message?.content?.find(block => block.type === 'tool_result')?.content
  if (typeof result !== 'string') throw new Error(`Missing ${role} Script result for phase ${phase}`)
  return result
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
          PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin`, HOME: root, TMPDIR: root,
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
      const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as {
        requests: CapturedRequest[]; edits: string[]; file: string; forbidden: boolean;
        fixedWrite: string | null; mainDirectResult: string | null; workerDirectResult?: string;
        workerSecondWrite: string | null; deniedWrite: boolean; buildEffects: string;
      }
      const initial = evidence.requests.filter(request => request.phase === 0)
      expect(new Set(initial.map(request => request.role)))
        .toEqual(new Set(['main', 'general-purpose', 'Explore', 'read-script', 'fixed-list']))
      for (const { role, tools: declarations, system } of initial) {
        const tools = declarations.map(tool => tool.name)
        if (role === 'fixed-list') {
          expect(tools).toContain('Read')
          expect(tools).toContain('Write')
          expect(tools).not.toContain('REPL')
          expect(system).not.toContain('Promise.all')
          expect(system).not.toContain('Use REPL')
          continue
        }
        const script = declarations.find(tool => tool.name === 'REPL')
        const description = script?.description ?? ''
        const poll = declarations.find(tool => tool.name === 'Poll')
        if (role === 'main') expect(poll).toBeDefined()
        if (poll) {
          expect(description).toMatch(/automatically.+wait this turn.+call Poll directly/i)
          expect(poll.description).toMatch(/notification or user message/i)
          expect(poll.description).toMatch(/same response.+only those Scripts/i)
          expect(poll.description).toMatch(/end your turn.+wake you/i)
          expect(poll.description).toContain('queued means no code has run')
          expect(poll.description).toContain('waiting_for_tool means the named child has not run')
          expect(poll.description).toContain('publishing means the Script is delivering its result')
        } else {
          expect(description).not.toContain('call Poll')
        }
        expect(description).not.toContain('Call Poll in the same reply to wait')
        expect(description).toMatch(/each output\(value\) appends.+implicit result/i)
        expect(description).not.toContain('Use block:true to wait')
        if (tools.includes('TaskOutput')) {
          expect(description).toMatch(/after completion.+TaskOutput\(.+block:false.+task.status/i)
        }
        const canEdit = role === 'main' || role === 'general-purpose'
        const canRun = role !== 'read-script'
        const example = description.match(/```js\n([\s\S]*?)\n```/)?.[1] ?? ''
        expect(example).toContain('Promise.all')
        expect(example.includes('await edit(')).toBe(canEdit)
        expect(example.includes('bun test ./')).toBe(canEdit)
        expect(example.includes('$`')).toBe(canRun)
        expect(description).toContain('Read(input: { file_path: string')
        expect(description).toMatch(/\.lines\(\).*trailing empty string.*\.filter\(Boolean\)/)
        expect(description).toMatch(/await Read\(\{\s*file_path:.+pages:/)
        expect(description).toMatch(/images.+PDF.+next.+request/i)
        expect(description).toMatch(/\.lines\(\)[^.\n]*(?:string array|array of strings)/i)
        expect(description).toMatch(/\.slice\(offset, limit\)[^.\n]*text[^.\n]*1-based offset/i)
        expect(/long commands?[^\n]*check[^\n]*\.running before reading/i.test(description)).toBe(canRun)
        expect(/Bash\(\{.+run_in_background:\s*true.+work_lifetime:\s*"service"/.test(description)).toBe(canRun)
        expect(/run_in_background:\s*true,\s*work_lifetime:\s*"finite"/.test(description)).toBe(canRun)
        expect(description.includes('output(build.backgroundTaskId ?? build)')).toBe(canRun)
        expect(/Bash task ID separate from the Script ID.+announces completion.+exit code/.test(description)).toBe(canRun)
        expect(description.includes('after receiving the launch result')).toBe(canRun && Boolean(poll))
        expect(description).toContain('other Scripts or tools may still wait')
        expect(description).toContain('a queued Script has not started')
        expect(description).toContain('Do not resubmit pending Scripts')
        expect(description).not.toContain('Independent Scripts can proceed during tool waits')
        expect(description.includes('Late logs and value arrive together after review')).toBe(canRun && Boolean(poll))
        const backgroundDescription = (script?.input_schema ?? script?.parameters)?.properties.run_in_background.description
        expect(backgroundDescription).toContain('The Script or its child tools may still be waiting')
        expect(description.includes('Bash(input: ')).toBe(canRun)
        expect(description.includes('Write(input: ')).toBe(canEdit)
        expect(description.includes('Edit(input: { file_path:')).toBe(canEdit && provider === 'claude')
        expect(description.includes('apply_patch(input: ')).toBe(canEdit && provider === 'gpt')
        expect(description).toContain('Avoid helper names like output')
        expect(description.includes('Delete File requires a prior standalone Read outside Script')).toBe(canEdit && provider === 'gpt')
        expect(description.includes('await edit(path,')).toBe(canEdit)
        expect(description.includes('await write(path,')).toBe(canEdit)
        expect(description.includes('await sh`command`.text()')).toBe(canRun)
        expect(description.includes('$.ShellError')).toBe(canRun)
        expect(description.includes('stdout and stderr merged')).toBe(canRun)
        expect(description.includes('original stdout minus one trailing newline')).toBe(canRun)
        expect(description.includes('running or partial results are refused')).toBe(canRun)
        expect(description.includes('up to 64 MiB UTF-8 if it fits in the Script heap')).toBe(canRun)
        for (const option of ['.cwd(', '.env(', '.nothrow()', '.timeout(', '.readRange(', '.spillComplete']) {
          expect(description.includes(option)).toBe(canRun)
        }
        for (const api of ['await file(path).text()', 'tools.list()', 'searchTools(', 'describeTool(', 'console.tail(', 'preview(']) {
          expect(description).toContain(api)
        }
        expect(description).toMatch(/uncaught.+stops new tool/i)
        expect(description).toMatch(/reassign.+unfinished/i)
        expect(description).toMatch(/detached.+unreported/i)
        expect(description).toMatch(/host stops.+reject/i)
        expect(description).toMatch(/file instructions.+next model request/i)
        expect(description).not.toContain('Child calls run in submission order')
        for (const name of ['Read', 'Bash', 'Write', 'Edit', 'apply_patch']) expect(tools).not.toContain(name)
        expect(system).toContain('Use REPL for granted file and shell operations.')
        expect(system).toContain('Promise.all')
        expect(system).toMatch(/independent reads.+separate/i)
        expect(system).toMatch(/next decision.+judgment/i)
        expect(system).toMatch(/retain.+intermediate results.+functions across cells/i)
        expect(system).toMatch(/check results.+reusable helpers/i)
        expect(system).toMatch(/empty results.+failed or incomplete/i)
        expect(system).toMatch(/working code, not deliverable code.+logic and effects clear/i)
        expect(system).toContain('pipeline')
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
      // These are the very examples sent over the provider transport. Verify
      // what the next request sees, including guards against missing/ambiguous
      // targets, explicit test selection, filtered paths and a promised result.
      const result = (role: string, phase: number) => {
        const text = lastResult(evidence.requests, role, phase)
        expect(text).toContain('[Code Mode] completed')
        return JSON.parse(text.split('\n\n[Code Mode]')[0]!)
      }
      const callers = ['src/consumer with spaces.ts', 'test/retry.test.ts']
      const write = result('general-purpose', 1)
      expect(write.edited).toBe('src/retry.ts')
      expect(write.callers.sort()).toEqual(callers)
      expect(write.test.exitCode).toBe(0)
      expect(write.test.stdout).toMatch(/\b1 pass\b/)
      const definition = 'export function retryPolicy() { return { maxAttempts: 3 } }'
      expect(evidence.edits).toEqual([definition.replace('3', '5') + '\n', definition + '\n', '// no definition\n'])
      for (const phase of [2, 3]) {
        const stopped = lastResult(evidence.requests, 'general-purpose', phase)
        expect(stopped).toContain('[Code Mode] failed')
        expect(stopped).toContain('2 child calls completed; 0 failed')
        expect(stopped).toContain('Expected one definition')
      }
      const explore = result('Explore', 2)
      expect(explore.target).toBe('src/retry.ts')
      expect(explore.callers.sort()).toEqual(callers)
      expect(explore.source).toBe(definition + '\n')
      expect(result('read-script', 2)).toEqual({ definition, tested: true })
      const buildRequests = evidence.requests.filter(request => request.parent === 'background-build' && request.role === 'main')
      const buildResult = (phase: number) => {
        const text = lastResult(buildRequests, 'main', phase)
        expect(text).toContain('[Code Mode] completed')
        return text.split('\n\n[Code Mode]')[0]!
      }
      const taskId = buildResult(1)
      expect(taskId).toMatch(/^b[a-z0-9]+$/)
      expect(buildResult(2)).toBe('x')
      const wake = JSON.stringify(buildRequests.find(request => request.phase === 3)?.messages)
      expect(wake).toContain('Task notification')
      expect(wake).toContain(`Task ID: ${taskId}`)
      expect(JSON.parse(buildResult(4))).toMatchObject({ retrieval_status: 'success', task: { task_id: taskId, task_type: 'local_bash', status: 'failed', exitCode: 7 } })
      expect(evidence.buildEffects).toBe('xy')
      for (const role of ['Explore', 'read-script']) {
        expect(result(role, 1)).toMatchObject({
          shell: role === 'Explore' ? 'function' : 'undefined', edit: 'undefined', write: 'undefined',
        })
      }
      const reminder = 'Prefer Script (REPL) for file edits in Code Mode.'
      const reminders = (role: string, phase: number) => JSON.stringify(
        evidence.requests.find(request => request.role === role && request.phase === phase)?.messages,
      ).split(reminder).length - 1
      expect(reminders('general-purpose', 3)).toBe(0) // Previous edits ran inside Script.
      expect(reminders('general-purpose', 4)).toBe(1)
      expect(reminders('general-purpose', 5)).toBe(1)
      expect(reminders('main', 2)).toBe(1)
      expect(reminders('main', 3)).toBe(1)
      expect(reminders('fixed-list', 1)).toBe(0)
      expect(evidence.mainDirectResult).toBe(provider === 'gpt' ? 'direct patch\n' : 'direct write')
      expect(evidence.workerDirectResult).toBe(provider === 'gpt' ? 'direct write' : definition.replace('3', '99') + '\n')
      expect(evidence.workerSecondWrite).toBe('direct write')
      expect(evidence.deniedWrite).toBe(false)
      expect(lastResult(evidence.requests, 'main', 3)).toMatch(/denied|permission/i)
      expect(evidence.fixedWrite).toBe('direct write')
      expect(evidence.file).toBe('read-only-fixture-source')
      expect(evidence.forbidden).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 35_000)
}
