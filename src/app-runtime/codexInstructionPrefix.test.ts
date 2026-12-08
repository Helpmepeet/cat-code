import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Scenario = 'full' | 'prefix' | 'session-memory' | 'websocket' | 'websocket-refresh' | 'worker' | 'estimate'
type Request = {
  instructions?: string
  input: Array<{ role?: string; content?: string | Array<{ text?: string }> }>
  previous_response_id?: string
  prompt_cache_key?: string
}

async function withFixture(testFixture: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-prefix-')))
  try {
    await Promise.all([mkdir(join(root, 'config')), mkdir(join(root, 'workspace'))])
    await testFixture(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function capture(root: string, scenario: Scenario, phase = 'run', blockingLimit?: number): Promise<Request[]> {
  const child = Bun.spawn([
    process.execPath, '--feature=BREAK_CACHE_COMMAND',
    ...(scenario === 'prefix' ? ['--feature=REACTIVE_COMPACT'] : []),
    new URL('./codexInstructionPrefix.fixture.ts', import.meta.url).pathname, scenario, phase,
  ], {
    cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
    env: {
      PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
      CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
      CLAUDE_CODE_USE_OPENAI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      ENABLE_CLAUDE_CODE_SM_COMPACT: scenario === 'session-memory' ? '1' : '0',
      DISABLE_CLAUDE_CODE_SM_COMPACT: scenario === 'session-memory' ? '0' : '1',
      DISABLE_AUTO_COMPACT: '1', ENABLE_TOOL_SEARCH: 'false',
      ...(blockingLimit === undefined ? {} : { CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: String(blockingLimit) }),
    },
  })
  const timer = setTimeout(() => child.kill(), 20_000)
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]).finally(() => clearTimeout(timer))
  if (code !== 0) throw new Error(`Codex instruction fixture (${scenario}/${phase}) failed (${code})\n${stderr}\n${stdout}`)
  return JSON.parse(await readFile(join(root, 'requests.json'), 'utf8'))
}

const parentMarker = 'Stable parent fixture instructions.'

function expectPrefix(request: Request, marker: string) {
  expect(request.instructions ?? '').toBe('')
  expect(request.input[0]?.role).toBe('developer')
  const content = request.input[0]?.content
  expect(Array.isArray(content) ? content[0]?.text : content).toContain(marker)
  expect(JSON.stringify(request.input).split(marker)).toHaveLength(2)
  return JSON.stringify(request.input[0])
}

for (const strategy of ['full', 'prefix', 'session-memory'] as const) {
  test(`Codex reassembles one stable prefix after ${strategy} compaction and transcript resume`, async () => {
    await withFixture(async root => {
      const requests = await capture(root, strategy)
      expect(requests).toHaveLength(strategy === 'session-memory' ? 3 : 4)
      const fresh = requests[0]!
      const later = requests[1]!
      const compacted = requests.at(-1)!
      const [resumed] = await capture(root, strategy, 'resume')
      const stable = expectPrefix(fresh, parentMarker)
      for (const request of [later, compacted, resumed!]) {
        expect(expectPrefix(request, parentMarker)).toBe(stable)
        expect(request.prompt_cache_key).toBe(fresh.prompt_cache_key)
      }
      expect(JSON.stringify(fresh.input[1])).toContain('volatile-one')
      const summary = strategy === 'session-memory' ? 'Isolated Session Memory summary.' : 'Isolated model-generated compaction summary.'
      for (const request of [compacted, resumed!]) {
        expect(JSON.stringify(request.input)).toContain(summary)
        expect(JSON.stringify(request.input).includes('Finished isolated request 1.')).toBe(strategy !== 'full')
      }
    })
  }, 35_000)
}

test('WebSocket appends only new input and replays changed developer context after the stable prefix', async () => {
  await withFixture(async root => {
    const [fresh, continued, rebased] = await capture(root, 'websocket')
    const stable = expectPrefix(fresh!, parentMarker)
    expect(JSON.stringify(fresh!.input[1])).toContain('volatile-one')
    expect(continued!.instructions ?? '').toBe('')
    expect(continued!.previous_response_id).toBe('prefix-response-0')
    expect(continued!.input).toHaveLength(1)
    expect(JSON.stringify(continued!.input)).toContain('Second fixture turn.')
    expect(rebased!.previous_response_id).toBeUndefined()
    expect(expectPrefix(rebased!, parentMarker)).toBe(stable)
    expect(JSON.stringify(rebased!.input[1])).toContain('volatile-two')
  })
}, 25_000)

test('WebSocket delivers refreshed user-role workspace instructions and resumes incremental sends', async () => {
  await withFixture(async root => {
    const originalRule = 'Use the original workspace rule.'
    const updatedRule = 'Use the updated workspace rule.'
    await writeFile(join(root, 'workspace', 'CLAUDE.md'), `${originalRule}\n`)

    const requests = await capture(root, 'websocket-refresh')
    expect(requests).toHaveLength(4)
    const [fresh, continued, refreshed, continuedAfterRefresh] = requests
    expect(fresh!.input.find(item => JSON.stringify(item).includes(originalRule))?.role).toBe('user')
    expect(continued!.previous_response_id).toBe('prefix-response-0')
    expect(continued!.input).toEqual([{ role: 'user', content: 'Second fixture turn.' }])

    expect(refreshed!.input.find(item => JSON.stringify(item).includes(updatedRule))?.role).toBe('user')
    expect(JSON.stringify(refreshed!.input)).not.toContain(originalRule)
    expect(refreshed!.previous_response_id).toBeUndefined()
    expect(refreshed!.prompt_cache_key).toBe(fresh!.prompt_cache_key)
    expect(continuedAfterRefresh!.previous_response_id).toBe('prefix-response-2')
    expect(continuedAfterRefresh!.input).toEqual([
      { role: 'user', content: 'Continue with the same refreshed instructions.' },
    ])
  })
}, 25_000)

test('a Codex worker starts with its own stable instructions', async () => {
  await withFixture(async root => {
    const [parent, worker, continuation] = await capture(root, 'worker')
    expectPrefix(parent!, parentMarker)
    expectPrefix(worker!, 'TASK CONTRACT: Use the available tools to complete the assigned task.')
    expect(JSON.stringify(worker!.input[0])).not.toContain(parentMarker)
    expect(worker!.prompt_cache_key).not.toBe(parent!.prompt_cache_key)
    expect(continuation!.previous_response_id).toBe('prefix-response-0')
  })
}, 25_000)

test('the first-turn context limit accounts for the stable Codex prompt once', async () => {
  await withFixture(async root => {
    expect(await capture(root, 'estimate', 'run', 25000)).toHaveLength(0)
  })
  await withFixture(async root => {
    const requests = await capture(root, 'estimate', 'run', 45000)
    expect(requests).toHaveLength(1)
    expectPrefix(requests[0]!, parentMarker)
  })
}, 30_000)
