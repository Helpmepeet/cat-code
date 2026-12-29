import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import type { Invocation, Scenario } from './codeModeReliability.fixture.js'
import type { Message } from '../types/message.js'

const TIMEOUT = 35_000

type TextBlock = { type: 'text'; text: string }
type ToolResult = { type: 'tool_result'; tool_use_id: string; is_error?: boolean; content: string | TextBlock[] }
type Block = TextBlock | ToolResult | { type: 'tool_use'; id: string; name: string }
type ModelMessage = { role: string; content: string | Block[] }
type ModelRequest = {
  messages?: ModelMessage[]
  system?: unknown
  input?: { type: string; role?: string; call_id?: string; output?: string | { text?: string }[] }[]
  tools?: { name: string }[]
}
type ScriptCall = {
  toolUseId: string
  status: string; name: string; error?: string; savedOutput?: { path: string; bytes: number }; result?: unknown
  input: unknown; inputOmission?: { bytes: number }
}
type Receipt = { kind: string; status: string; error?: string; taskId?: string; output: string; calls: ScriptCall[]; changedFiles: { path: string }[] }
type Evidence = {
  requests: { worker: boolean; body: ModelRequest }[]
  transcript: Message[]
  liveMessages: { type: string; subtype?: string; toolUseResult?: Receipt }[]
  permissionRequests: string[]
  sourcePath: string
  initialMessages?: { type: string; attachment?: { type: string } }[]
}

function script(code: string, background = false): Invocation {
  return { name: 'REPL', input: { description: 'Check Script reliability', code, ...(background ? { run_in_background: true } : {}) } }
}
const call = (name: string, input: Record<string, unknown>) => `tools.call(${JSON.stringify({ name, input })})`
const write = (path: string, content = 'fixture-effect') => call('Write', { file_path: path, content })
const read = (path: string) => call('Read', { file_path: path })

async function runFixture(root: string, codex?: boolean, resumePath?: string): Promise<Evidence> {
  const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModeReliability.fixture.ts', import.meta.url).pathname], {
    cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
    env: {
      PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
      CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
      ANTHROPIC_API_KEY: 'script-fixture-anthropic-key', CLAUDE_CODE_USE_OPENAI: codex ? '1' : '0',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', SCRIPT_RELIABILITY_ROOT: root,
      ...(resumePath && { SCRIPT_RELIABILITY_RESUME_PATH: resumePath }),
    },
  })
  const timer = setTimeout(() => child.kill(), 25_000)
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (code !== 0) throw new Error(`Script reliability fixture failed (${code}): ${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
  } finally { clearTimeout(timer) }
}

async function withScenario(setup: (workspace: string) => Scenario | Promise<Scenario>,
  check: (evidence: Evidence, workspace: string, root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'script-reliability-')))
  const workspace = join(root, 'workspace')
  try {
    await Promise.all([mkdir(workspace), mkdir(join(root, 'config'))])
    const scenario = await setup(workspace)
    await writeFile(join(root, 'scenario.json'), JSON.stringify(scenario))
    await check(await runFixture(root, scenario.codex), workspace, root)
  } finally { await rm(root, { recursive: true, force: true }) }
}

function requests(evidence: Evidence, worker = false): ModelRequest[] {
  return evidence.requests.filter(request => request.worker === worker).map(request => request.body)
}
function resultInRequest(request: ModelRequest, id: string): { text: string; isError?: boolean } {
  if (request.input) {
    const item = request.input.find(item => item.type === 'function_call_output' && item.call_id === id)
    if (!item?.output) throw new Error(`Missing Codex fixture result ${id}`)
    return { text: typeof item.output === 'string' ? item.output : item.output.map(block => block.text ?? '').join('\n') }
  }
  const block = request.messages?.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .find(block => block.type === 'tool_result' && block.tool_use_id === id)
  if (block?.type !== 'tool_result') throw new Error(`Missing Anthropic fixture result ${id}`)
  return { text: typeof block.content === 'string' ? block.content : block.content.map(item => item.text).join('\n'), isError: block.is_error }
}
function scriptResults(evidence: Evidence): Receipt[] {
  return evidence.transcript.flatMap(message => {
    const result = message.type === 'user' ? message.toolUseResult as Receipt | undefined : undefined
    return result?.kind === 'code-mode' ? [result] : []
  })
}
function selectedJson<T>(output: string): T {
  return JSON.parse(output.split('\n\n[Code Mode]')[0]!)
}
const exists = (path: string) => Bun.file(path).exists()

function largeFailure(workspace: string, background = false): Invocation {
  const wait = background ? "await sh`for ((wait=0;wait<500;wait++)); do [ -e release-background.txt ] && break; /bin/sleep 0.02; done`;" : ''
  return script(`${wait}
    await ${write(join(workspace, 'partial.txt'))};
    output('x'.repeat(60_000));
    throw new Error(['FIXTURE', 'AFTER', 'WRITE'].join('_'));
  `, background)
}

function assertLargeFailure(text: string, workspace: string) {
  expect(text.includes('FIXTURE_AFTER_WRITE')).toBe(true)
  expect(text.includes(join(workspace, 'partial.txt'))).toBe(true)
  expect(text).toMatch(/\[Code Mode\].*failed/i)
}

test.each([['Anthropic', false], ['Codex', true]] as const)('large Script failure reaches the next %s request', async (_provider, codex) => {
  await withScenario(workspace => ({ codex, cells: [largeFailure(workspace)] }), async (evidence, workspace) => {
    expect(await readFile(join(workspace, 'partial.txt'), 'utf8')).toBe('fixture-effect')
    const [receipt] = scriptResults(evidence)
    expect(receipt?.status).toBe('failed')
    const result = resultInRequest(requests(evidence)[1]!, 'cell_0')
    assertLargeFailure(result.text, workspace)
    if (!codex) expect(result.isError).toBe(true)
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('optional array entries keep their positions in Script results on %s', async (_provider, codex) => {
  await withScenario(workspace => ({ codex, cells: [
    script(`const values = [1, undefined, ['ok', {}.missing]];
      output(values);
      await ${write(join(workspace, 'after-output.txt'))};`),
    script('return values'),
  ] }), async (evidence, workspace) => {
    expect(scriptResults(evidence).map(r => r.status)).toEqual(['completed', 'completed'])
    expect(await readFile(join(workspace, 'after-output.txt'), 'utf8')).toBe('fixture-effect')
    const bodies = requests(evidence)
    for (const index of [0, 1]) {
      const result = resultInRequest(bodies[index + 1]!, 'cell_' + index)
      expect(selectedJson<unknown[]>(result.text)).toEqual([1, null, ['ok', null]])
    }
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('richer Script display stays separate from tool inputs on %s', async (_provider, codex) => {
  await withScenario(workspace => ({ codex, cells: [
    script(`const marker = Symbol('ready');
      const display = { list: [marker, NaN, Infinity, -Infinity, 9007199254740993n, , undefined],
        alive: true, absent: undefined, [Symbol('private')]: 'not selected' };
      output(display);`),
    script('return display'),
    script(`for (const [i, value] of display.list.slice(0, 5).entries()) {
      try { await tools.Write({file_path: ${JSON.stringify(workspace)} + '/bad-' + i + '.txt', content: value}); } catch {}
    }
    try { await tools.Write({file_path: ${JSON.stringify(join(workspace, 'symbol-key.txt'))},
      content: 'blocked', [marker]: 'hidden'}); } catch {}
    await ${write(join(workspace, 'valid.txt'), 'NaN')};`),
  ] }), async (evidence, workspace) => {
    const receipts = scriptResults(evidence)
    expect(receipts.map(r => r.status)).toEqual(['completed', 'completed', 'completed'])
    const bodies = requests(evidence)
    const display = { list: ['Symbol(ready)', 'NaN', 'Infinity', '-Infinity', '9007199254740993n', null, null], alive: true }
    for (const i of [0, 1]) {
      expect(selectedJson<unknown>(resultInRequest(bodies[i + 1]!, 'cell_' + i).text)).toEqual(display)
    }
    const result = resultInRequest(bodies[3]!, 'cell_2').text
    expect(result).toContain('6 requests refused before dispatch')
    expect(result).toContain('Request input could not be serialized')
    expect(receipts[2]!.calls.map(call => call.status)).toEqual(['completed'])
    expect(await readFile(join(workspace, 'valid.txt'), 'utf8')).toBe('NaN')
    for (const i of [0, 1, 2, 3, 4]) expect(await exists(join(workspace, `bad-${i}.txt`))).toBe(false)
    expect(await exists(join(workspace, 'symbol-key.txt'))).toBe(false)
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('unsafe JSON output distinguishes interruption from omission on %s', async (_provider, codex) => {
  await withScenario(workspace => ({ codex, cells: [
    script(`const saved = JSON.parse('{"constructor":"retained"}');
      await ${write(join(workspace, 'before.txt'))};
      output(saved);
      await ${write(join(workspace, 'after.txt'))};`),
    script('saved'),
    script('output(saved.constructor)'),
  ] }), async (evidence, workspace) => {
    expect(scriptResults(evidence).map(r => r.status)).toEqual(['failed', 'completed', 'completed'])
    expect(await readFile(join(workspace, 'before.txt'), 'utf8')).toBe('fixture-effect')
    expect(await exists(join(workspace, 'after.txt'))).toBe(false)
    const bodies = requests(evidence)
    const failed = resultInRequest(bodies[1]!, 'cell_0').text
    expect(failed).toContain('before.txt')
    expect(failed).toContain('Check which operations completed')
    const omitted = resultInRequest(bodies[2]!, 'cell_1').text
    expect(omitted).toContain('Final result omitted')
    expect(omitted).not.toContain('Check which operations completed')
    for (const text of [failed, omitted]) {
      expect(text).toContain('Inspect saved values locally')
      expect(text).not.toContain('retained')
    }
    expect(resultInRequest(bodies[3]!, 'cell_2').text).toContain('retained')
  })
}, TIMEOUT)

test('Script failures with blank errors or non-Error values preserve finished writes and failure status', async () => {
  const failures = [
    'throw Error("")',
    'throw new Error()',
    'throw Error("  \\n\\t  ")',
    'await Promise.reject(Error(""))',
    'throw ["NON", "ERROR", "FIXTURE"].join("_")',
  ]
  await withScenario(workspace => ({ cells: failures.map((action, i) => script(`
    await ${write(join(workspace, `before-${i}.txt`))};
    ${action};
    await ${write(join(workspace, `after-${i}.txt`))};
  `)) }), async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect(results.map(result => result.status)).toEqual(failures.map(() => 'failed'))
    for (const [i, receipt] of results.entries()) {
      const request = resultInRequest(requests(evidence)[i + 1]!, `cell_${i}`)
      expect(request.isError).toBe(true)
      expect(receipt.error?.trim()).toBeTruthy()
      expect(receipt.error!.length).toBeLessThanOrEqual(2_048)
      expect(request.text).toContain(receipt.error!)
      expect(request.text).toContain(join(workspace, `before-${i}.txt`))
      expect(await readFile(join(workspace, `before-${i}.txt`), 'utf8')).toBe('fixture-effect')
      expect(await exists(join(workspace, `after-${i}.txt`))).toBe(false)
    }
    expect(results.at(-1)?.error).toContain('NON_ERROR_FIXTURE')
  })
}, TIMEOUT)

test('retained closures reject stale bindings while partial destructuring and repaired values survive', async () => {
  await withScenario(workspace => ({ cells: [
    script(`const dest = ${JSON.stringify(join(workspace, 'stale.txt'))}; const later = 'stale'; const registry = [() => dest, () => later];`),
    script('const dest = JSON.parse("broken");'),
    script(`await ${write(join(workspace, 'indirect.txt'))};
      await tools.call({name:'Write', input:{file_path:registry[0](),content:'stale-write'}});`),
    script(`const [dest, later = JSON.parse("broken")] = [${JSON.stringify(join(workspace, 'new.txt'))}];`),
    script('output(registry[0]()); output(registry[1]());'),
    script('const later = undefined; output({repaired: registry[1]() === undefined, dest: registry[0]()});'),
  ] }), async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect(results.map(result => result.status)).toEqual(['completed', 'failed', 'failed', 'failed', 'failed', 'completed'])
    expect(results[2]?.error).toMatch(/\bdest\b/)
    expect(resultInRequest(requests(evidence)[3]!, 'cell_2').text).toContain(join(workspace, 'indirect.txt'))
    expect(await readFile(join(workspace, 'indirect.txt'), 'utf8')).toBe('fixture-effect')
    expect(await exists(join(workspace, 'stale.txt'))).toBe(false)
    expect(results[4]?.error).toMatch(/\blater\b/)
    expect(resultInRequest(requests(evidence)[5]!, 'cell_4').text).toContain(join(workspace, 'new.txt'))
    const repaired = { repaired: true, dest: join(workspace, 'new.txt') }
    expect(selectedJson<typeof repaired>(results[5]!.output)).toEqual(repaired)
  })
}, TIMEOUT)

test('uncaught failure stops new continuations and unstarted queued writes, and caught errors recover', async () => {
  await withScenario(workspace => ({ cells: [
    script(`${write(join(workspace, 'before.txt'))}.then(() => ${write(join(workspace, 'continuation.txt'))}); throw Error('CONTINUATION_STOP');`),
    script(`const pending = [
      sh\`/bin/sleep 0.15\`,
      ${write(join(workspace, 'queued.txt'))},
    ]; throw Error('QUEUE_STOP');`),
    script(`try { await Promise.reject(new Error('recovered')); } catch (error) { output('caught-rejection'); }
      await ${write(join(workspace, 'recovered.txt'))};`),
  ] }), async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect(results.map(result => result.status)).toEqual(['failed', 'failed', 'completed'])
    expect(await exists(join(workspace, 'continuation.txt'))).toBe(false)
    expect(await exists(join(workspace, 'queued.txt'))).toBe(false)
    expect(results[2]?.output).toContain('caught-rejection')
    expect(await readFile(join(workspace, 'recovered.txt'), 'utf8')).toBe('fixture-effect')
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('nested and chained assignment recovery is safe through %s', async (_provider, codex) => {
  await withScenario(workspace => {
    const stale = join(workspace, 'stale.txt')
    const repaired = join(workspace, 'repaired.txt')
    const skipped = join(workspace, 'skipped.txt')
    const useRetainedPath = `await tools.call({name:'Write', input:{file_path:retained(),content:'written'}})`
    return { codex, cells: [
      script(`let dest = ${JSON.stringify(stale)}, selected = 'old'; const retained = () => dest;`),
      script('if (true) dest = JSON.parse("broken");'),
      script(useRetainedPath),
      script(`dest = ${JSON.stringify(stale)}; selected = dest = await file("missing.txt").text();`),
      script(`const errors = [];
        for (const get of [retained, () => selected]) {
          try { get(); } catch (error) { errors.push(error.message); }
        }
        output(errors);`),
      script(`dest = ${JSON.stringify(repaired)}; await Promise.reject(Error('failed later'));
        dest = ${JSON.stringify(skipped)};`),
      script(useRetainedPath),
    ] }
  }, async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect(results.map(result => result.status)).toEqual(['completed', 'failed', 'failed', 'failed', 'completed', 'failed', 'completed'])
    const modelRequests = requests(evidence)
    expect(resultInRequest(modelRequests[3]!, 'cell_2').text).toContain('Unfinished assignment to dest')
    const staleNames = resultInRequest(modelRequests[5]!, 'cell_4').text
    expect(staleNames).toContain('Unfinished assignment to dest')
    expect(staleNames).toContain('Unfinished assignment to selected')
    expect(await exists(join(workspace, 'stale.txt'))).toBe(false)
    expect(await exists(join(workspace, 'skipped.txt'))).toBe(false)
    expect(await readFile(join(workspace, 'repaired.txt'), 'utf8')).toBe('written')
  })
}, TIMEOUT)

for (const codex of [false, true]) {
  test.each(['missing', 'off', 'on'] as const)(`${codex ? 'Codex' : 'Anthropic'} manual compact first after resume respects %s enrollment`, async mode => {
    await withScenario(() => ({ codex, cells: [], restartAfterCompact: true }), async (seed, _workspace, root) => {
      const preference = join(root, 'config', 'code-mode-preferences', basename(seed.sourcePath, '.jsonl') + '.mode')
      expect(await readFile(preference, 'utf8')).toBe('on\n')
      if (mode === 'missing') await rm(preference)
      if (mode === 'off') await writeFile(preference, 'off\n')
      await writeFile(join(root, 'scenario.json'), JSON.stringify({ codex, cells: [], compact: true, compactFirst: true }))
      const resumed = await runFixture(root, codex, seed.sourcePath)
      expect(resumed.liveMessages.some(message => message.subtype === 'compact_boundary')).toBe(true)
      const bodies = requests(resumed)
      expect(bodies).toHaveLength(2)
      for (const body of bodies) {
        const names = body.tools!.map(tool => tool.name)
        expect(names.includes('REPL')).toBe(mode === 'on')
        expect(names.includes('Bash')).toBe(mode !== 'on')
        expect(names.includes('Read')).toBe(mode !== 'on')
        const prompt = JSON.stringify(body.system ?? body.input?.filter(item => item.role === 'developer'))
        expect(prompt.includes('persistent programming environment')).toBe(mode === 'on')
      }
    })
  }, TIMEOUT)
}

test('large foreground failure stays visible to the compaction request', async () => {
  await withScenario(workspace => ({ compact: true, cells: [largeFailure(workspace)] }), async (evidence, workspace) => {
    expect(evidence.liveMessages.some(message => message.subtype === 'compact_boundary')).toBe(true)
    expect(await readFile(join(workspace, 'partial.txt'), 'utf8')).toBe('fixture-effect')
    const modelRequests = requests(evidence)
    const result = resultInRequest(modelRequests[2]!, 'cell_0')
    assertLargeFailure(result.text, workspace)
    expect(result.isError).toBe(true)
    const postCompact = JSON.stringify(modelRequests[3]!.messages)
    expect(postCompact).toContain('Inspected the isolated Script results.')
    expect(postCompact).not.toContain('"type":"tool_use","id":"cell_0"')
    expect(postCompact).not.toContain('x'.repeat(100))
    assertLargeFailure(postCompact, workspace)
  })
}, TIMEOUT)

test('generic Script file operations reject paths that would select a different file', async () => {
  await withScenario(async workspace => {
    await mkdir(join(workspace, 'nested', 'inside'), { recursive: true })
    await symlink('nested/inside', join(workspace, 'link'))
    await writeFile(join(workspace, 'foo.txt'), 'root-source')
    await writeFile(join(workspace, 'nested', 'foo.txt'), 'nested-source')
    const edit = (path: string) => call('Edit', { file_path: path, old_string: 'source', new_string: 'changed' })
    return { cells: [
      script(`await ${read('link/../foo.txt')}`),
      script(`await ${edit('link/../foo.txt')}`),
      script(`await ${write(' new.txt')}`),
      script(`await ${write('./ literal.txt')}`),
      script(`await ${write('link/new.txt')};`),
    ] }
  }, async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect({
      root: await readFile(join(workspace, 'foo.txt'), 'utf8'),
      nested: await readFile(join(workspace, 'nested', 'foo.txt'), 'utf8'),
      trimmedNameExists: await exists(join(workspace, 'new.txt')),
    }).toEqual({ root: 'root-source', nested: 'nested-source', trimmedNameExists: false })
    expect(await readFile(join(workspace, ' literal.txt'), 'utf8')).toBe('fixture-effect')
    expect(await readFile(join(workspace, 'nested', 'inside', 'new.txt'), 'utf8')).toBe('fixture-effect')
    expect(results.map(result => result.status)).toEqual(['failed', 'failed', 'failed', 'completed', 'completed'])
    expect(resultInRequest(requests(evidence)[4]!, 'cell_3').text).toContain('./ literal.txt')
    expect(resultInRequest(requests(evidence)[5]!, 'cell_4').text).toContain(join(workspace, 'nested', 'inside', 'new.txt'))
  })
}, TIMEOUT)

test('Script patch headers cannot silently trim a filename', async () => {
  await withScenario(() => ({ codex: true, cells: [
    script(`await ${call('apply_patch', { input: '*** Begin Patch\n*** Add File:  ambiguous.txt\n+wrong\n*** End Patch' })}`),
    script(`await ${call('apply_patch', { input: '*** Begin Patch\n*** Add File: ./ literal-patch.txt\n+right\n*** End Patch' })}`),
  ] }), async (evidence, workspace) => {
    expect(await exists(join(workspace, 'ambiguous.txt'))).toBe(false)
    expect(await readFile(join(workspace, ' literal-patch.txt'), 'utf8')).toBe('right\n')
    expect(scriptResults(evidence).map(result => result.status)).toEqual(['failed', 'completed'])
    expect(resultInRequest(requests(evidence)[1]!, 'cell_0').text).toContain('leading or trailing whitespace')
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('failed notebook global assignments fence dependent writes through %s', async (_provider, codex) => {
  await withScenario(workspace => ({ codex, cells: [
    script(`let dest = ${JSON.stringify(join(workspace, 'stale.txt'))}, hits = 0; const get = () => dest;`),
    script('globalThis.dest = JSON.parse("broken");'),
    script(`await tools.call({name:'Write', input:{file_path:get(),content:'wrong'}});`),
    script(`globalThis.dest = ${JSON.stringify(join(workspace, 'second.txt'))}; globalThis[(hits++, "dest")] = JSON.parse("broken");`),
    script('output(hits); output(get());'),
    script('globalThis.dest = undefined; output(get() === undefined);'),
  ] }), async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect(await exists(join(workspace, 'stale.txt'))).toBe(false)
    expect(results.map(result => result.status)).toEqual(['completed', 'failed', 'failed', 'failed', 'failed', 'completed'])
    expect(resultInRequest(requests(evidence)[3]!, 'cell_2').text).toContain('Unfinished assignment to dest')
    expect(resultInRequest(requests(evidence)[5]!, 'cell_4').text).toMatch(/^1\n.*\n.*\n.*Unfinished assignment/s)
    expect(resultInRequest(requests(evidence)[6]!, 'cell_5').text).toStartWith('true')
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('a compacted background Script with durable effects recovers after process death through %s', async (_provider, codex) => {
  await withScenario(workspace => ({
    codex, compact: true, compactBeforeBackground: true, restartAfterCompact: true, cells: [largeFailure(workspace, true)],
  }), async (seed, workspace, root) => {
    const raw = (await readFile(seed.sourcePath, 'utf8')).trimEnd().split('\n')
    const rows = raw.map(line => JSON.parse(line))
    const terminal = rows.findIndex(row => row.type === 'user' && !row.isVirtual &&
      row.toolUseResult?.cellId === 'cell_0' && row.toolUseResult.status === 'failed')
    expect(terminal).toBeGreaterThan(0)
    const launcher = rows.findIndex(row => row.toolUseResult?.cellId === 'cell_0' && row.toolUseResult.status === 'running')
    const boundary = rows.findIndex(row => row.subtype === 'compact_boundary')
    expect(launcher).toBeGreaterThanOrEqual(0)
    expect(boundary).toBeGreaterThan(launcher)
    expect(boundary).toBeLessThan(terminal)
    expect(rows.slice(0, terminal).some(row => row.isVirtual && row.toolUseResult?.filePath === join(workspace, 'partial.txt'))).toBe(true)
    expect(await readFile(join(workspace, 'partial.txt'), 'utf8')).toBe('fixture-effect')
    await writeFile(seed.sourcePath, raw.slice(0, terminal).join('\n') + '\n')
    const resumed = await runFixture(root, codex, seed.sourcePath)
    expect(resumed.liveMessages.some(message => message.subtype === 'compact_boundary')).toBe(true)
    for (const request of requests(resumed)) {
      const body = JSON.stringify(request.messages ?? request.input)
      expect(body).toContain(join(workspace, 'partial.txt'))
      expect(body).toContain('final outcome is unknown')
      expect(body).toContain('2 child calls completed')
      expect(body.match(/final outcome is unknown/g)).toHaveLength(1)
      expect(body).not.toContain('FIXTURE_AFTER_WRITE')
    }
    await writeFile(seed.sourcePath, raw.join('\n') + '\n')
    const intact = await runFixture(root, codex, seed.sourcePath)
    for (const request of requests(intact)) {
      const body = JSON.stringify(request.messages ?? request.input)
      expect(body).toContain(join(workspace, 'partial.txt'))
      expect(body.match(/FIXTURE_AFTER_WRITE/g)).toHaveLength(1)
      expect(body).not.toContain('final outcome is unknown')
    }
  })
}, TIMEOUT)

test('a fresh process restores a Script receipt immediately after compaction and through repeated compaction', async () => {
  await withScenario(workspace => ({
    compact: true, restartAfterCompact: true, cells: [largeFailure(workspace)],
  }), async (seed, workspace, root) => {
    const saved = (await readFile(seed.sourcePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const savedAttachment = saved.find(row => row.type === 'attachment' && row.attachment?.type === 'script_outcomes')
    expect(savedAttachment).toBeDefined()
    assertLargeFailure(savedAttachment.attachment.receipts[0].text, workspace)
    expect(await readFile(join(workspace, 'partial.txt'), 'utf8')).toBe('fixture-effect')
    const resumed = await runFixture(root, false, seed.sourcePath)
    expect(resumed.initialMessages?.filter(row => row.type === 'attachment' && row.attachment?.type === 'script_outcomes')).toHaveLength(1)
    const resumedRequests = requests(resumed)
    expect(resumedRequests).toHaveLength(3)
    for (const request of resumedRequests) {
      const body = JSON.stringify(request.messages)
      assertLargeFailure(body, workspace)
      expect(body.match(/FIXTURE_AFTER_WRITE/g)).toHaveLength(1)
      expect(body).not.toContain('"type":"tool_use","id":"cell_0"')
    }
  })
}, TIMEOUT)

test.each([['retained', false], ['compacted', true]] as const)('large background failure reaches the next model turn with a %s launcher', async (_label, compact) => {
  await withScenario(workspace => ({ compact, compactBeforeBackground: compact, cells: [largeFailure(workspace, true)] }), async (evidence, workspace) => {
    if (compact) expect(evidence.liveMessages.some(message => message.subtype === 'compact_boundary')).toBe(true)
    expect(await readFile(join(workspace, 'partial.txt'), 'utf8')).toBe('fixture-effect')
    const finished = scriptResults(evidence).find(result => result.taskId && result.status === 'failed')
    expect(finished).toBeDefined()
    const modelRequests = requests(evidence)
    const followUp = modelRequests.at(-1)!
    const delivered = followUp.messages?.filter(message => message.role === 'user').map(message => typeof message.content === 'string'
      ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')).join('\n') ?? ''
    assertLargeFailure(delivered, workspace)
    if (compact) expect(JSON.stringify(followUp.messages)).not.toContain('"type":"tool_use","id":"cell_0"')
  })
}, TIMEOUT)

test('Script runs all 17 writes across a dispatch window and reports each real effect once', async () => {
  await withScenario(workspace => ({ cells: [script(`const results = await Promise.allSettled(
    Array.from({length: 17}, async (_, i) => await tools.call({name:'Write', input:{file_path:${JSON.stringify(workspace)} + '/burst-' + i + '.txt', content:'burst'}})));
    output({completed: results.filter(r => r.status === 'fulfilled').length, refused: results.filter(r => r.status === 'rejected').length});
  `)] }), async (evidence, workspace) => {
    for (let i = 0; i < 17; i++) expect(await readFile(join(workspace, `burst-${i}.txt`), 'utf8')).toBe('burst')
    const result = resultInRequest(requests(evidence)[1]!, 'cell_0')
    const counts = { completed: 17, refused: 0 }
    expect(selectedJson<typeof counts>(result.text)).toEqual(counts)
    expect(result.text).toContain('17 child calls completed')
    expect(result.text).not.toContain('refused before dispatch')
    const calls = scriptResults(evidence)[0]!.calls
    expect(new Set(calls.map(call => call.toolUseId)).size).toBe(17)
    expect(calls.every(call => call.status === 'completed')).toBe(true)
  })
}, TIMEOUT)

test('caught invalid requests still count as refused in the model receipt', async () => {
  await withScenario(() => ({ cells: [script(`
    try { await tools.call(null); } catch {}
    try { await tools.discover({op: "unknown"}); } catch {}
  `)] }), async evidence => {
    const result = resultInRequest(requests(evidence)[1]!, 'cell_0')
    expect(result.text).toContain('[Code Mode] completed')
    expect(result.text).toContain('0 child calls completed')
    expect(result.text).toContain('2 requests refused before dispatch')
    expect(result.text).toContain('Expected a request object')
    expect(result.text).toContain('Unknown discovery operation')
  })
}, TIMEOUT)

test('Script keeps the 16-pending and 256-attempt budgets distinct', async () => {
  const discover = "tools.discover({op:'search', query:'Read', max:1})"
  await withScenario(() => ({ cells: [
    script(`output((await Promise.all(Array.from({length: 16}, () => ${discover}))).length);`),
    script(`for (let i = 0; i < 17; i++) await ${discover}; output('17 sequential calls completed');`),
    script(`for (let i = 0; i < 257; i++) await ${discover}; output('attempt 257 unexpectedly ran');`),
    script(`await ${discover}; output('new cell budget');`),
  ] }), async evidence => {
    const modelRequests = requests(evidence)
    const result = (i: number) => resultInRequest(modelRequests[i + 1]!, `cell_${i}`).text
    expect(result(0)).toStartWith('16\n\n[Code Mode] completed')
    expect(result(1)).toStartWith('17 sequential calls completed\n\n[Code Mode] completed')
    expect(result(2)).toContain('1 request refused before dispatch')
    expect(result(2)).toContain('256 request attempts')
    expect(result(2)).not.toContain('attempt 257 unexpectedly ran')
    expect(result(3)).toStartWith('new cell budget\n\n[Code Mode] completed')
  })
}, TIMEOUT)

test('Script completes three 44 KB writes in one cell and bounds their display inputs', async () => {
  const paths = Array.from({ length: 3 }, (_, i) => `accumulated-${i}.txt`)
  const body = 'x'.repeat(44_000)
  await withScenario(workspace => ({ cells: [script(`
    const results = [];
    ${paths.map(path => `results.push((await tools.call({name:'Write', input:{file_path:${JSON.stringify(join(workspace, path))}, content:'x'.repeat(44000)}})).isError);`).join('\n')}
    output(results);
  `)] }), async (evidence, workspace) => {
    const pathsWritten = paths.map(path => join(workspace, path))
    for (const path of pathsWritten) expect(await readFile(path, 'utf8')).toBe(body)
    const [receipt] = scriptResults(evidence)
    expect(receipt?.status).toBe('completed')
    expect(receipt?.changedFiles.map(file => file.path)).toEqual(pathsWritten)
    expect(receipt?.calls.map(call => call.status)).toEqual(['completed', 'completed', 'completed'])
    expect(receipt?.calls[0]?.input).toEqual({ file_path: pathsWritten[0], content: body })
    expect(receipt?.calls[2]).toMatchObject({
      input: { file_path: pathsWritten[2], omitted: true },
      inputOmission: { bytes: Buffer.byteLength(JSON.stringify({ file_path: pathsWritten[2], content: body })) },
    })
    const result = resultInRequest(requests(evidence)[1]!, 'cell_0').text
    expect(selectedJson<boolean[]>(result)).toEqual([false, false, false])
    expect(result).toContain('3 child calls completed')
  })
}, TIMEOUT)

test('Script audit remains bounded when the whole attempt budget writes files', async () => {
  const body = 'z'.repeat(50 * 1024)
  await withScenario(workspace => ({ cells: [script(`
    const path = ${JSON.stringify(workspace)} + '/many-';
    for (let i = 0; i < 255; i++) {
      await write(path + i + '.txt', 'z'.repeat(50 * 1024) + i);
    }
    await write(path + 'small.txt', 'small');
  `)] }), async (evidence, workspace) => {
    for (let i = 0; i < 255; i++) {
      expect((await readFile(join(workspace, `many-${i}.txt`), 'utf8')) === body + i).toBe(true)
    }
    expect(await readFile(join(workspace, 'many-small.txt'), 'utf8')).toBe('small')
    const [receipt] = scriptResults(evidence)
    expect(receipt?.status).toBe('completed')
    expect(receipt?.calls).toHaveLength(256)
    expect(receipt?.changedFiles).toHaveLength(256)
    expect(receipt?.calls.filter(call => call.inputOmission)).toHaveLength(253)
    expect(receipt?.calls.at(-1)?.input).toEqual({ file_path: join(workspace, 'many-small.txt'), content: 'small' })
    expect(Buffer.byteLength(JSON.stringify(evidence.transcript))).toBeLessThan(1024 * 1024)
    expect(resultInRequest(requests(evidence)[1]!, 'cell_0').text).toContain('256 child calls completed')
  })
}, TIMEOUT)

function exactWriteInput(filePath: string, inputBytes: number) {
  const segment = '🧪\\\u0000\n'
  const wrapperBytes = Buffer.byteLength(JSON.stringify({ file_path: filePath, content: '' }))
  const segmentBytes = Buffer.byteLength(JSON.stringify(segment)) - 2
  const repetitions = Math.floor((inputBytes - wrapperBytes) / segmentBytes)
  const padding = 'x'.repeat((inputBytes - wrapperBytes) % segmentBytes)
  return {
    body: segment.repeat(repetitions) + padding,
    expression: `${JSON.stringify(segment)}.repeat(${repetitions}) + ${JSON.stringify(padding)}`,
  }
}

test('Script writes an exact 2 MiB serialized child input across frames and refuses the next byte', async () => {
  const limit = 2 * 1024 * 1024
  await withScenario(workspace => {
    const named = join(workspace, 'named.txt')
    const helper = join(workspace, 'helper.txt')
    const refused = join(workspace, 'refused.txt')
    return { cells: [
      script(`output(await tools.Write({file_path:${JSON.stringify(named)}, content:${exactWriteInput(named, limit).expression}}));`),
      script(`output(await write(${JSON.stringify(helper)}, ${exactWriteInput(helper, limit).expression}));`),
      script(`
        try { await tools.call({name:'Write', input:{file_path:${JSON.stringify(refused)}, content:${exactWriteInput(refused, limit + 1).expression}}}); }
        catch (error) { output(error.message); }
        await ${write(join(workspace, 'after-refusal.txt'))};
      `),
    ] }
  }, async (evidence, workspace) => {
    const named = join(workspace, 'named.txt')
    const helper = join(workspace, 'helper.txt')
    const refused = join(workspace, 'refused.txt')
    for (const file_path of [named, helper]) {
      const { body } = exactWriteInput(file_path, limit)
      expect(Buffer.byteLength(JSON.stringify({ file_path, content: body }))).toBe(limit)
      expect((await readFile(file_path)).equals(Buffer.from(body))).toBe(true)
    }
    expect(await exists(refused)).toBe(false)
    expect(await readFile(join(workspace, 'after-refusal.txt'), 'utf8')).toBe('fixture-effect')
    const modelRequests = requests(evidence)
    const namedReceipt = selectedJson(resultInRequest(modelRequests[1]!, 'cell_0').text)
    expect(namedReceipt).toEqual({
      type: 'create', filePath: named, bytesWritten: Buffer.byteLength(exactWriteInput(named, limit).body), outputIncomplete: true,
    })
    expect(selectedJson<number>(resultInRequest(modelRequests[2]!, 'cell_1').text)).toBe(Buffer.byteLength(exactWriteInput(helper, limit).body))
    const rejection = resultInRequest(modelRequests[3]!, 'cell_2').text
    expect(rejection).toContain(`Serialized child tool input is ${limit + 1} bytes. The per-call limit is 2 MiB (${limit} bytes).`)
    expect(rejection).toContain('1 request refused before dispatch')
    expect(scriptResults(evidence).map(receipt => receipt.calls.length)).toEqual([1, 1, 1])
    expect(Buffer.byteLength(JSON.stringify(evidence.transcript))).toBeLessThan(128 * 1024)
    expect(JSON.stringify(modelRequests)).not.toMatch(/(?:🧪[^🧪]{0,20}){8}/u)

    // Assert the published SDK boundary here. The desktop projector is built
    // and tested under its own module aliases and TypeScript configuration.
    const { toSDKMessages } = await import('../utils/messages/mappers.js')
    const sdk = toSDKMessages(evidence.transcript)
    const receipt = scriptResults(evidence)[0]!
    const omitted = { omitted: true, file_path: named, bytes: limit }
    expect(sdk).toContainEqual(expect.objectContaining({
      type: 'user', tool_use_result: expect.objectContaining({
        cellId: 'cell_0', changedFiles: [{ path: named }],
        calls: [expect.objectContaining({
          name: 'Write', status: 'completed', inputOmission: { bytes: limit }, input: expect.objectContaining(omitted),
        })],
      }),
    }))
    expect(sdk).toContainEqual(expect.objectContaining({
      type: 'assistant', message: expect.objectContaining({ content: [expect.objectContaining({
        id: receipt.calls[0]!.toolUseId, name: 'Write', input: expect.objectContaining(omitted),
      })] }),
    }))
    expect(Buffer.byteLength(JSON.stringify(sdk))).toBeLessThan(128 * 1024)
  })
}, TIMEOUT)

test('a large named Edit reports the applied file once without echoing the full replacement', async () => {
  await withScenario(async workspace => {
    const path = join(workspace, 'large-edit.txt')
    await writeFile(path, 'anchor\n')
    return { cells: [script(`
      const file_path = ${JSON.stringify(path)}
      await tools.Read({file_path})
      const receipt = await tools.Edit({file_path,old_string:"anchor",new_string:"x".repeat(400000)})
      output({path:receipt.filePath, error:receipt.error ?? null, partial:receipt.outputIncomplete})
    `)] }
  }, async (evidence, workspace) => {
    const path = join(workspace, 'large-edit.txt')
    expect(await readFile(path, 'utf8') === 'x'.repeat(400_000) + '\n').toBe(true)
    const edit = selectedJson<{ path: string; error: string | null; partial: boolean }>(
      resultInRequest(requests(evidence)[1]!, 'cell_0').text,
    )
    expect(edit).toEqual({
      path, error: null, partial: true,
    })
    const receipt = scriptResults(evidence)[0]!
    expect(receipt.changedFiles).toEqual([{ path }])
    expect(receipt.calls.map(call => call.name)).toEqual(['Read', 'Edit'])
    expect(JSON.stringify(evidence.transcript)).not.toContain('x'.repeat(100_000))
  })
}, TIMEOUT)

test('Script bare Read may resolve a symbol in another file while file().text() requires the exact file', async () => {
  const actual = 'export function findFixture() { return "substitute-contents"; }\n'
  await withScenario(async workspace => {
    await writeFile(join(workspace, 'actual.ts'), actual)
    await writeFile(join(workspace, 'empty.txt'), '')
    const requested = join(workspace, 'findFixture.ts')
    return { cells: [
      script(`output((await ${read(requested)}).content);`),
      script(`output(await file(${JSON.stringify(requested)}).text());`),
      script(`const path = ${JSON.stringify(join(workspace, 'actual.ts'))};
        output({first: await file(path).text(), second: await file(path).text(), empty: await file(${JSON.stringify(join(workspace, 'empty.txt'))}).text()});`),
    ] }
  }, async (evidence, workspace) => {
    expect(await exists(join(workspace, 'findFixture.ts'))).toBe(false)
    const native = resultInRequest(requests(evidence)[1]!, 'cell_0').text
    expect(native).toContain('Returned complete function')
    expect(native).toContain('substitute-contents')
    const exact = resultInRequest(requests(evidence)[2]!, 'cell_1').text
    expect(exact).toMatch(/different file|exact/i)
    expect(exact).not.toContain('substitute-contents')
    const exactPaths = resultInRequest(requests(evidence)[3]!, 'cell_2').text
    const exactContents = { first: actual, second: actual, empty: '' }
    expect(selectedJson<typeof exactContents>(exactPaths)).toEqual(exactContents)
  })
}, TIMEOUT)

test('Script file helper follows normal Read permissions', async () => {
  await withScenario(async workspace => {
    const path = join(workspace, 'denied.txt')
    await writeFile(path, 'undelivered-read-contents')
    return { denyRead: true, cells: [script(`output(await file(${JSON.stringify(path)}).text());`)] }
  }, async evidence => {
    expect(evidence.permissionRequests).toEqual(['Read'])
    const result = resultInRequest(requests(evidence)[1]!, 'cell_0')
    expect(result.text).toContain('Fixture denied read permission.')
    expect(result.text).not.toContain('undelivered-read-contents')
  })
}, TIMEOUT)

test('read-only worker gets file() and cannot gain edit or shell via Script helpers', async () => {
  await withScenario(async workspace => {
    const path = join(workspace, 'read-only.txt')
    await writeFile(path, 'worker fixture content')
    return {
      cells: [{ name: 'Agent', input: { description: 'Run read-only Script worker', subagent_type: 'Explore', prompt: 'Read-only Script reliability worker fixture.' } }],
      workerCells: [script(`output({file: typeof file, edit: typeof edit, shell: typeof sh, read: await file(${JSON.stringify(path)}).text()});`)],
    }
  }, async (evidence, workspace) => {
    expect(await readFile(join(workspace, 'read-only.txt'), 'utf8')).toBe('worker fixture content')
    const workerRequests = requests(evidence, true)
    expect(workerRequests[0]?.tools?.map(tool => tool.name)).toContain('REPL')
    const result = resultInRequest(workerRequests[1]!, 'worker_0').text
    const expected = { file: 'function', edit: 'undefined', shell: 'undefined', read: 'worker fixture content' }
    expect(selectedJson<typeof expected>(result)).toEqual(expected)
  })
}, TIMEOUT)

test('Script proves escaped saved shell bytes and rejects incomplete text', async () => {
  const captured = '\\'.repeat(50_000)
  await withScenario(async workspace => {
    await writeFile(join(workspace, 'escaped.txt'), captured)
    return { cells: [
      script("const result = await sh`/bin/cat escaped.txt`; output({ error: result.isError, complete: result.dataComplete, saved: result.savedOutput });"),
      script("try { await sh`/bin/cat escaped.txt`.text(); } catch (error) { output(String(error)); }"),
      script("output(await sh`printf 'before'; printf 'error' >&2; printf 'after'`.text());"),
      script("try { await sh`/bin/cat escaped.txt; exit 9`.text(); } catch (error) { output('caught-shell-failure'); }"),
    ] }
  }, async (evidence, _workspace, root) => {
    const [receipt, helper, merged, failed] = scriptResults(evidence)
    const result = selectedJson<{ error: boolean; complete: boolean; saved: { path: string; bytes: number } }>(receipt!.output)
    expect(result.error).toBe(false)
    expect(result.complete).toBe(false)
    expect(result.saved.bytes).toBe(Buffer.byteLength(captured))
    const helperText = helper!.output.split('\n\n[Code Mode]')[0]!
    const helperSaved = helper!.calls[0]?.savedOutput
    expect(helperSaved?.bytes).toBe(result.saved.bytes)
    expect(helperText).toContain(helperSaved!.path)
    expect(helperText).toMatch(/96 KiB.*limit/i)
    for (const savedPath of [result.saved.path, helperSaved!.path]) {
      const fromRoot = relative(root, await realpath(savedPath))
      expect(isAbsolute(fromRoot) || fromRoot.startsWith('..')).toBe(false)
      expect(await readFile(savedPath)).toEqual(Buffer.from(captured))
    }
    expect(merged!.output).toStartWith('beforeerrorafter\n\n[Code Mode]')
    expect(failed!.output).toStartWith('caught-shell-failure\n\n[Code Mode]')
    expect(failed!.calls[0]?.savedOutput).toBeUndefined()
  })
}, TIMEOUT)

test('the next model request counts unlisted child errors and saved outputs', async () => {
  await withScenario(async workspace => {
    await writeFile(join(workspace, 'large-shell-output.txt'), '\\'.repeat(50_000))
    const failedCommands = Array.from({ length: 6 }, (_, i) => `await sh\`printf detail-${i}; exit 7\`;`)
    const savedCommands = Array.from({ length: 5 }, () => 'await sh`/bin/cat large-shell-output.txt`;')
    return { cells: [script([...failedCommands, ...savedCommands, "output('handled child failures');"].join('\n'))] }
  }, async evidence => {
    const [scriptResult] = scriptResults(evidence)
    expect(scriptResult?.status).toBe('completed')
    expect(scriptResult?.calls.filter(call => call.status === 'failed')).toHaveLength(6)
    const captures = scriptResult!.calls.flatMap(call => call.savedOutput ? [call.savedOutput] : [])
    expect(captures).toHaveLength(5)
    const providerText = resultInRequest(requests(evidence)[1]!, 'cell_0').text
    expect(providerText).toContain('2 additional child error details omitted')
    expect(providerText).toContain('1 additional saved-output reference omitted')
    expect(providerText).not.toContain('ledger')
    expect(captures.filter(capture => providerText.includes(capture.path))).toHaveLength(4)
  })
}, TIMEOUT)

test.each([['Anthropic', false], ['Codex', true]] as const)('stale-read preflight prevents an earlier file write through %s', async (_provider, codex) => {
  await withScenario(workspace => ({ codex, cells: [
    script('const dest = "old";'),
    script('const dest = JSON.parse("broken"); const later = "never initialized";'),
    script(`const receipt = await ${write(join(workspace, 'must-not-exist.txt'))}; return dest;`),
    script(`await tools.Write({file_path: ${JSON.stringify(join(workspace, 'named-must-not-exist.txt'))}, content: "wrong"}); return dest;`),
    script(`await write(${JSON.stringify(join(workspace, 'alias-must-not-exist.txt'))}, "wrong"); return dest;`),
    script(`try { dest; } catch { output(typeof dest); } const later = "repaired"; await ${write(join(workspace, 'repaired.txt'))};`),
  ] }), async (evidence, workspace) => {
    const results = scriptResults(evidence)
    expect(results.map(result => result.status)).toEqual(['completed', 'failed', 'failed', 'failed', 'failed', 'completed'])
    expect(resultInRequest(requests(evidence)[2]!, 'cell_1').text).toContain('Not set by this script: dest, later.')
    expect(resultInRequest(requests(evidence)[3]!, 'cell_2').text).toContain('Nothing in this script ran')
    for (const [index, path] of ['must-not-exist.txt', 'named-must-not-exist.txt', 'alias-must-not-exist.txt'].entries()) {
      expect(results[index + 2]!.calls).toEqual([])
      expect(results[index + 2]!.error).toContain('Nothing in this script ran')
      expect(await exists(join(workspace, path))).toBe(false)
    }
    expect(await readFile(join(workspace, 'repaired.txt'), 'utf8')).toBe('fixture-effect')
  })
}, TIMEOUT)
