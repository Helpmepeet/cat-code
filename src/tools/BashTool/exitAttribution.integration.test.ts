import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import { asAgentId } from '../../types/ids.js'
import { getCwd } from '../../utils/cwd.js'
import { ShellError } from '../../utils/errors.js'
import { BashTool, getBashExecutionSettings, readScriptShellSavedOutput } from './BashTool.js'
import { getScriptShellOutcome, publishScriptShellOutcome } from './shellOutcome.js'

// The whole engine path for one Bash call: BashTool.call → Shell.exec →
// bashProvider (real snapshot, real marker) → ExecResult.exitAttribution →
// interpretCommandResult → a ShellError, which the tool runner turns into an
// is_error tool_result, or a normal result. Config state is isolated so the
// snapshot lands in a temp dir, and an agentId keeps `cd` in a command from
// moving this process's cwd.

let work: string
let configDir: string
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'bash-exit-attr-'))
  configDir = mkdtempSync(join(tmpdir(), 'bash-exit-attr-config-'))
  writeFileSync(join(work, 'file.txt'), 'hello\n')
  process.env.CLAUDE_CONFIG_DIR = configDir
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  rmSync(work, { recursive: true, force: true })
  rmSync(configDir, { recursive: true, force: true })
})

function context(): ToolUseContext {
  let state = getDefaultAppState()
  return {
    abortController: new AbortController(),
    getAppState: () => state,
    setAppState: (update: (prev: typeof state) => typeof state) => {
      state = update(state)
    },
    agentId: asAgentId('exit-attribution-test'),
    toolUseId: 'toolu_exit_attribution',
  } as unknown as ToolUseContext
}

async function runBash(command: string) {
  try {
    const result = await BashTool.call(
      { command, description: 'exit attribution test' },
      context(),
    )
    return { failed: false as const, data: result.data }
  } catch (error) {
    if (error instanceof ShellError) return { failed: true as const, code: error.code }
    throw error
  }
}

const file = () => join(work, 'file.txt')

describe('Bash exit attribution through the engine', () => {
  test('oversized failed output publishes a readable retained file including its ending', async () => {
    let failure: ShellError | undefined
    try {
      await BashTool.call({
        command: `printf 'BEGIN\\n'; head -c 100000 /dev/zero | tr '\\000' x; printf '\\nFINAL_FAILURE_MARKER\\n'; exit 7`,
        description: 'Produce oversized failed output',
      }, context())
    } catch (error) {
      if (!(error instanceof ShellError)) throw error
      failure = error
    }
    expect(failure?.code).toBe(7)
    expect(failure?.stderr).toContain('<persisted-output>')
    const path = failure?.stderr.match(/Full output saved to: (.+)/)?.[1]
    expect(path).toBeDefined()
    const retained = readFileSync(path!, 'utf8')
    expect(retained).toStartWith('BEGIN\n')
    expect(retained).toEndWith('FINAL_FAILURE_MARKER\n')
    expect(retained.length).toBeGreaterThan(100000)
  })

  test('cd fails, grep never runs: the call fails', async () => {
    const result = await runBash(`cd /does-not-exist && grep hello ${file()}`)
    expect(result).toEqual({ failed: true, code: 1 })
  })

  test('false && grep: the call fails', async () => {
    expect(await runBash(`false && grep hello ${file()}`)).toEqual({
      failed: true,
      code: 1,
    })
  })

  test('true && grep with no match: a no-match result, not a failure', async () => {
    const result = await runBash(`true && grep missing ${file()}`)
    expect(result.failed).toBe(false)
    expect(result.failed === false && result.data.returnCodeInterpretation).toBe(
      'No matches found',
    )
  })

  test('the reported compound command with no listener is not a failure', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = server.port
    server.stop(true)
    const result = await runBash(
      `ls -la ${work} && git --version && lsof -nP -iTCP:${port} -sTCP:LISTEN`,
    )
    expect(result.failed).toBe(false)
    expect(result.failed === false && result.data.stdout).toContain('file.txt')
  })

  test('no evidence file outlives a call', async () => {
    await runBash(`true && grep missing ${file()}`)
    await runBash(`false && grep missing ${file()}`)
    const leftovers = readdirSync(tmpdir()).filter(name => /^claude-.*-exit-/.test(name))
    expect(leftovers).toEqual([])
  })
})


describe('Script shell evidence from native Bash', () => {
  async function capture(command: string, { timeout, scopedCwd = false, dollar = false }: {
    timeout?: number
    scopedCwd?: boolean
    dollar?: boolean
  } = {}) {
    try {
      const { data } = await BashTool.call(
        { command, description: 'Script shell evidence fixture', timeout },
        {
          ...context(),
          ...(scopedCwd ? { agentId: undefined } : {}),
          codeModeUntrimmedBashOutput: true,
          codeModeWaitForShellTimeout: dollar,
          preventCodeModeCwdChanges: () => scopedCwd,
        },
      )
      return { source: data, result: data }
    } catch (error) {
      if (!(error instanceof ShellError)) throw error
      return { source: error, result: {} }
    }
  }

  test('reports native exit numbers and eligible semantics', async () => {
    writeFileSync(join(work, 'different.txt'), 'different\n')
    const examples = [
      [`grep missing ${file()}`, 'No matches found'],
      [`egrep missing ${file()}`, 'No matches found'],
      [`fgrep missing ${file()}`, 'No matches found'],
      [`diff ${file()} ${join(work, 'different.txt')}`, 'Files differ'],
      [`git diff --no-index ${file()} ${join(work, 'different.txt')}`, 'Files differ'],
      [`cd ${work} && git grep --no-index missing -- file.txt`, 'No matches found'],
      ['test -f /does-not-exist', 'Condition is false'],
      ['[ -f /does-not-exist ]', 'Condition is false'],
      ['find /does-not-exist', 'Some directories were inaccessible'],
    ]
    for (const [command, note] of examples) {
      const captureResult = await capture(command!)
      publishScriptShellOutcome(captureResult.source, captureResult.result, false)
      expect(getScriptShellOutcome(captureResult.result)).toMatchObject({ exitCode: 1, note, truncated: false })
    }
  })

  test('keeps unstarted, shadowed, and ambiguous pipeline exit statuses as errors', async () => {
    for (const command of [
      'false && git grep --no-index missing',
      'git() { return 1; }; git grep missing',
      'set -o pipefail; false | egrep missing',
    ]) {
      const { source, result } = await capture(command)
      expect(source).toBeInstanceOf(ShellError)
      publishScriptShellOutcome(source, result, false)
      expect(getScriptShellOutcome(result)?.exitCode).toBe(1)
      expect(getScriptShellOutcome(result)?.note).toBeUndefined()
    }
  })

  test('a concurrent read pins and preserves cwd and retains native timeout handoff', async () => {
    const cwd = getCwd()
    const scope = await capture(`cd ${work} && pwd -P`, { scopedCwd: true })
    if (scope.source instanceof ShellError) throw scope.source
    expect(scope.source.stdout.trim()).toBe(realpathSync(work))
    expect(getCwd()).toBe(cwd)

    const { source, result } = await capture("printf 'START\n'; sleep 0.15; printf 'FINISH\n'", { timeout: 5, scopedCwd: true })
    if (source instanceof ShellError) throw source
    publishScriptShellOutcome(source, result, false)
    const outcome = getScriptShellOutcome(result)
    expect(outcome?.exitCode).toBeNull()
    expect(outcome?.running?.taskId).toBe(source.backgroundTaskId)
    const outputPath = outcome?.running?.outputPath
    expect(outputPath).toBeDefined()
    let captured: string | undefined
    for (let tries = 0; tries < 100 && !captured?.includes('FINISH'); tries++) {
      await Bun.sleep(10)
      captured = await Bun.file(outputPath!).text().catch(() => undefined)
    }
    expect(captured).toBe('START\nFINISH\n')
  })

  test('a dollar shell waits for its timeout and keeps one native process', async () => {
    const receiptPath = join(work, 'timeout-runs.txt')
    const command = `printf 'once\\n' >> '${receiptPath}'; sleep 0.2; printf 'finished\\n'`
    const settings = getBashExecutionSettings({ command, timeout: 15 }, false, true, true)
    expect(settings.automaticBackgroundAfterMs).toBeNull()
    expect(settings.timeoutMs).toBe(15)

    const { source, result } = await capture(command, { timeout: 15, scopedCwd: true, dollar: true })
    publishScriptShellOutcome(source, result, false)
    const outcome = getScriptShellOutcome(result)
    if (!settings.canBackground) {
      expect(source).toBeInstanceOf(ShellError)
      expect(outcome?.running).toBeUndefined()
      expect(outcome).toMatchObject({
        exitCode: 143,
        stderr: 'Command timed out after 15 ms.',
        truncated: true,
        truncationReason: 'Shell output stopped when the command timed out.',
      })
      return
    }
    expect(outcome?.exitCode).toBeNull()
    expect(outcome?.running).toBeDefined()
    let text: string | undefined
    for (let tries = 0; tries < 100 && !text?.includes('finished'); tries++) {
      await Bun.sleep(10)
      text = await Bun.file(outcome!.running!.outputPath).text().catch(() => undefined)
    }
    expect(text).toBe('finished\n')
    expect(readFileSync(receiptPath, 'utf8')).toBe('once\n')
  })

  test('an explicit exit 143 does not claim a timeout', async () => {
    const { source, result } = await capture('exit 143', { dollar: true })
    publishScriptShellOutcome(source, result, false)
    expect(getScriptShellOutcome(result)).toMatchObject({ exitCode: 143, stderr: '', truncated: false })
  })

  test('environment and cwd setup failures preserve their own exits and prevent terminal command semantics', async () => {
    for (const setup of [
      `cd -- '${join(work, 'missing-child')}' || exit $?`,
      "readonly SCRIPT_FIXTURE=original; export SCRIPT_FIXTURE=changed || exit $?",
    ]) {
      const { source, result } = await capture(`${setup}\ngrep missing ${file()}`, { dollar: true, scopedCwd: true })
      expect(source).toBeInstanceOf(ShellError)
      publishScriptShellOutcome(source, result, false)
      const outcome = getScriptShellOutcome(result)
      expect(outcome?.exitCode).toBeGreaterThan(0)
      expect(outcome?.note).toBeUndefined()
      expect(outcome?.stdout).toMatch(/missing-child|read-?only/)
    }

    const { source, result } = await capture(
      `cd -- '${work}' || exit $?\nexport SCRIPT_FIXTURE=literal || exit $?\nprintf '%s\\n' "$SCRIPT_FIXTURE"\ngrep missing file.txt`,
      { dollar: true, scopedCwd: true },
    )
    publishScriptShellOutcome(source, result, false)
    expect(getScriptShellOutcome(result)).toMatchObject({
      exitCode: 1, note: 'No matches found', stdout: 'literal\n', truncated: false,
    })
  })

  test('preserves actual failed stdout and never relies on a formatted error marker', async () => {
    const { source, result } = await capture("printf 'Exit code 91\n\n... [230 characters truncated] ...\n'; exit 7")
    expect(source).toBeInstanceOf(ShellError)
    expect(getScriptShellOutcome(result)).toBeUndefined()
    publishScriptShellOutcome(source, result, false)
    expect(getScriptShellOutcome(result)).toMatchObject({
      exitCode: 7,
      stdout: 'Exit code 91\n\n... [230 characters truncated] ...\n',
      truncated: false,
    })
    const oversized = await capture("head -c 120000 /dev/zero | tr '\\000' z; exit 23")
    publishScriptShellOutcome(oversized.source, oversized.result, false)
    expect(getScriptShellOutcome(oversized.result)).toMatchObject({ exitCode: 23, truncated: true, truncationReason: 'The middle of the failed command’s output was omitted.' })
    expect(getScriptShellOutcome(oversized.result)?.stdout).toMatch(/^z+\n\.\.\. \[middle of the output omitted\] \.\.\.\nz+$/)
    const elided = await capture("printf 'FIRST'; head -c 15000 /dev/zero | tr '\\000' z; printf 'LAST'; exit 5")
    publishScriptShellOutcome(elided.source, elided.result, false)
    expect(getScriptShellOutcome(elided.result)).toMatchObject({
      exitCode: 5, truncated: true, truncationReason: 'The middle of the failed command’s output was omitted.',
    })
    expect(getScriptShellOutcome(elided.result)?.stdout).toMatch(/^FIRSTz+\n\.\.\. \[middle of the output omitted\] \.\.\.\nz+LAST$/)
  })

  test('reads complete saved text only while its original file is unchanged', async () => {
    const { source } = await capture("head -c 120000 /dev/zero | tr '\\000' z")
    if (source instanceof ShellError) throw source
    expect(await readScriptShellSavedOutput(source, 200000)).toBeUndefined()
    publishScriptShellOutcome(source, source, false)
    expect(await readScriptShellSavedOutput(source, 100000)).toBeUndefined()
    const full = await readScriptShellSavedOutput(source, 200000)
    expect(full?.text).toBe('z'.repeat(120000))
    writeFileSync(full!.path, 'a'.repeat(120000))
    expect(await readScriptShellSavedOutput(source, 200000)).toBeUndefined()
  })

  test('rejects invalid UTF-8 and filtered content outside the inline preview', async () => {
    const prefix = "head -c 120000 /dev/zero | tr '\\000' z;"
    for (const suffix of ["printf '\\377'", "printf '\\n<claude-code-hint v=1 type=plugin value=a@b />\\n'"]) {
      const { source } = await capture(prefix + suffix)
      if (source instanceof ShellError) throw source
      publishScriptShellOutcome(source, source, false)
      expect(await readScriptShellSavedOutput(source, 200000)).toBeUndefined()
    }
  })
})
