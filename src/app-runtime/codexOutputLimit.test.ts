import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexNamespacedToolName } from '../utils/codexToolName.js'

type Transport = 'http' | 'websocket'
type Scenario = 'continue' | 'limit' | 'streamed-tool' | 'terminal-tool' |
  'end-turn-false' | 'end-turn-true' | 'end-turn-missing' | 'end-turn-tool' |
  'end-turn-empty' | 'end-turn-reasoning' | 'end-turn-empty-true' | 'end-turn-empty-missing' |
  'tool-namespaces' | 'unknown-namespace' | 'reasoning-effort' | 'initial-persistent-effort' |
  'persistent-build' | 'persistent-background' | 'persistent-stop' | 'persistent-pause' | 'persistent-stale' |
  'persistent-fallback' | 'persistent-http-404' | 'persistent-scheduled' | 'persistent-goal' | 'persistent-extra' |
  'persistent-disabled' | 'persistent-env' | 'persistent-raw' |
  'malformed-json' | 'malformed-shape' | 'malformed-parseable' | 'malformed-arguments-done' | 'malformed-twice' |
  'malformed-empty' | 'malformed-mixed' | 'malformed-conflicting-final' | 'malformed-terminal-output' |
  'malformed-hosted' | 'malformed-transport-cut' | 'malformed-incomplete-status' |
  'malformed-recovers-action' | 'malformed-custom-patch' |
  'malformed-terminal-cut' | 'malformed-custom-terminal-cut' | 'malformed-unpaired-cut' |
  'malformed-worker-recovers' | 'malformed-worker-exhausts'
type Evidence = {
  requests: Array<{
    transport: Transport
    body: {
      input: Array<{ type?: string; role?: string; content?: string | Array<{ text?: string }>; call_id?: string;
        name?: string; namespace?: string; reasoning?: { effort: string }; encrypted_content?: string; summary?: unknown[];
        output?: unknown; arguments?: string }>
      previous_response_id?: string
      reasoning?: { effort: string }
      tools?: Array<{ type: string; name: string; tools?: Array<{ name: string }> }>
      include?: string[]
    }
  }>
  result: { type: string; is_error: boolean; result?: string; stop_reason?: string }
  wroteFile: boolean
  patchResult?: string | null
  workerInstruction?: string
  workerReceiptStates?: string[]
  assistantText?: string[]
  effects?: string
  clockStatus: Array<{ until: number | null; unavailableReason?: string }>
  rejectedContinuation: boolean
  calls: string[]
  recordedCalls?: Array<{ id: string; name: string; codexNamespace?: string }>
}

async function capture(transport: Transport, scenario: Scenario): Promise<Evidence> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-output-limit-')))
  try {
    await Promise.all([mkdir(join(root, 'config')), mkdir(join(root, 'workspace'))])
    const child = Bun.spawn([
      process.execPath, '--feature=CODE_MODE',
      new URL('./codexOutputLimit.fixture.ts', import.meta.url).pathname, transport, scenario,
    ], {
      cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        CLAUDE_CODE_USE_OPENAI: '1', ANTHROPIC_API_KEY: 'fixture-not-a-credential',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        DISABLE_AUTO_COMPACT: '1', ENABLE_TOOL_SEARCH: 'false',
      },
    })
    const timer = setTimeout(() => child.kill(), 15_000)
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (code !== 0) throw new Error(`Codex fixture (${transport}/${scenario}) failed (${code}): ${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function expectContinuation(request: Evidence['requests'][number], lastParagraph: number) {
  expect(request.body.previous_response_id).toBeUndefined()
  const assistantText = request.body.input.filter(item => item.role === 'assistant')
    .flatMap(({ content }) => typeof content === 'string' ? [content] : content?.map(block => block.text) ?? [])
  expect(assistantText).toEqual(Array.from({ length: lastParagraph + 1 }, (_, index) => `Delivered paragraph ${index}.`))
  const resume = request.body.input.at(-1)
  expect(resume?.role).toBe('user')
  const text = typeof resume?.content === 'string' ? resume.content : resume?.content?.[0]?.text
  expect(text).toContain('Output token limit hit. Resume directly')
}

for (const transport of ['http', 'websocket'] as const) {
  for (const flag of ['false', 'true', 'missing'] as const) {
    test(`Codex honors end_turn=${flag} in prose over ${transport}`, async () => {
      const { requests, result, assistantText } = await capture(transport, `end-turn-${flag}`)
      const expected = flag === 'false'
        ? ['The first part is ready.', 'The second part is ready.']
        : ['The first part is ready.']
      expect(requests.map(request => request.transport)).toEqual(Array(expected.length).fill(transport))
      expect(assistantText).toEqual(expected)
      expect(result).toMatchObject({ type: 'result', is_error: false, result: expected.at(-1) })
    }, 20_000)
  }

  for (const output of ['empty', 'reasoning'] as const) {
    test(`Codex honors end_turn=false after ${output} output over ${transport}`, async () => {
      const { requests, result, assistantText } = await capture(transport, `end-turn-${output}`)
      expect(requests.map(request => request.transport)).toEqual([transport, transport])
      expect(assistantText).toEqual(['The second part is ready.'])
      expect(result).toMatchObject({ type: 'result', is_error: false, result: 'The second part is ready.' })
      const next = requests[1]!.body
      if (transport === 'websocket') {
        expect(next.previous_response_id).toBe('end-turn-response-0')
        expect(next.input).toEqual([])
      } else if (output === 'reasoning') {
        expect(next.input).toContainEqual({ type: 'reasoning', summary: [], encrypted_content: 'opaque-reasoning-0' })
      } else {
        expect(next.input).toEqual(requests[0]!.body.input)
      }
    }, 20_000)
  }
  for (const flag of ['true', 'missing'] as const) {
    test(`Codex stops on an empty response with end_turn=${flag} over ${transport}`, async () => {
      const { requests, result, assistantText } = await capture(transport, `end-turn-empty-${flag}`)
      expect(requests.map(request => request.transport)).toEqual([transport])
      expect(assistantText).toEqual([])
      expect(result.is_error).toBe(false)
      expect(result.stop_reason).toBe('end_turn')
    }, 20_000)
  }

  test(`Codex dispatches, authorizes, and replays tool namespaces over ${transport}`, async () => {
    const { requests, result, calls, recordedCalls } = await capture(transport, 'tool-namespaces')
    expect(requests.map(request => request.transport)).toEqual([transport, transport])
    const declarations = requests[0]!.body.tools ?? []
    expect(declarations.filter(tool => tool.type === 'namespace').map(tool => [tool.name, tool.tools?.map(member => member.name)]))
      .toEqual([['clock', ['sleep']], ['calendar', ['sleep']], ['unapproved', ['sleep']]])
    expect(declarations).toContainEqual(expect.objectContaining({ type: 'function', name: 'sleep' }))
    expect(calls.sort()).toEqual(['calendar:2', 'clock:1', 'flat:4'])
    expect(recordedCalls).toEqual([
      { id: 'Clock', name: codexNamespacedToolName('clock', 'sleep') },
      { id: 'Calendar', name: codexNamespacedToolName('calendar', 'sleep') },
      { id: 'Denied', name: codexNamespacedToolName('unapproved', 'sleep') },
      { id: 'Default', name: 'sleep', codexNamespace: 'functions' },
    ])
    const next = requests[1]!.body
    expect(next.input.filter(item => item.type === 'function_call_output').map(item => item.call_id).sort())
      .toEqual(['Calendar', 'Clock', 'Default', 'Denied'])
    expect(JSON.stringify(next.input.find(item => item.call_id === 'Denied' && item.type === 'function_call_output')?.output))
      .toContain('denied')
    if (transport === 'websocket') {
      expect(next.previous_response_id).toBe('namespace-response')
      expect(next.input.every(item => item.type === 'function_call_output')).toBe(true)
    } else {
      expect(next.input.filter(item => item.type === 'function_call').map(item => [item.namespace, item.name]))
        .toEqual([['clock', 'sleep'], ['calendar', 'sleep'], ['unapproved', 'sleep'], ['functions', 'sleep']])
      expect(JSON.parse(next.input.find(item => item.type === 'function_call' && item.call_id === 'Calendar')!.arguments!))
        .toEqual({ show_line_numbers: true, duration_ms: 2 })
    }
    expect(result).toMatchObject({ is_error: false, result: 'The second part is ready.' })
  }, 20_000)

  test(`Codex rejects an unknown namespace without invoking its flat namesake over ${transport}`, async () => {
    const { requests, result, calls, recordedCalls } = await capture(transport, 'unknown-namespace')
    const name = codexNamespacedToolName('unknown', 'sleep')
    expect(requests.map(request => request.transport)).toEqual([transport])
    expect(calls).toEqual([])
    expect(recordedCalls).toEqual([{ id: 'Unknown', name }])
    expect(result.stop_reason).toBe(`unknown_tool:${name}`)
  }, 20_000)

  test(`Astra sends initial persistent effort as disabled over ${transport}`, async () => {
    const { requests, result } = await capture(transport, 'initial-persistent-effort')
    expect(requests).toHaveLength(1)
    expect(requests[0]!.body.reasoning?.effort).toBe('disabled')
    expect(requests[0]!.body.include).toContain('reasoning.encrypted_content')
    expect(result.is_error).toBe(false)
  }, 20_000)

  test(`Astra preserves the request effort and appends effort changes over ${transport}`, async () => {
    const { requests, result } = await capture(transport, 'reasoning-effort')
    expect(requests.map(request => request.transport)).toEqual(Array(4).fill(transport))
    const bodies = requests.map(request => request.body)
    expect(bodies.map(body => body.reasoning)).toEqual(Array(4).fill(bodies[0]!.reasoning))
    const updates = bodies.map(body => body.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning?.effort))
    if (transport === 'websocket') {
      expect(bodies.map(body => body.previous_response_id))
        .toEqual([undefined, undefined, 'end-turn-response-1', undefined])
      expect(updates).toEqual([[], ['disabled'], [], ['disabled', 'high']])
    } else {
      expect(updates).toEqual([[], ['disabled'], ['disabled'], ['disabled', 'high']])
      expect(bodies[3]!.input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content))
        .toEqual(['opaque-reasoning-0', 'opaque-reasoning-1', 'opaque-reasoning-2'])
    }
    expect(result.is_error).toBe(false)
  }, 20_000)

  test(`Codex executes an action once during explicit continuation over ${transport}`, async () => {
    const { requests, result, assistantText, effects } = await capture(transport, 'end-turn-tool')
    expect(requests.map(request => request.transport)).toEqual([transport, transport, transport])
    const toolResults = requests.map(request => request.body.input
      .filter(item => item.type === 'function_call_output')
      .map(item => item.call_id))
    expect(toolResults).toEqual([[], [], ['append-call']])
    expect(effects).toBe('effect\n')
    expect(assistantText).toEqual(['The first part is ready.', 'The second part is ready.'])
    expect(result).toMatchObject({ type: 'result', is_error: false, result: 'The second part is ready.' })
  }, 20_000)

  test(`Codex continues delivered text after an output limit over ${transport}`, async () => {
    const { requests, result } = await capture(transport, 'continue')
    expect(requests.map(request => request.transport)).toEqual([transport, transport])
    expectContinuation(requests[1]!, 0)
    expect(result).toMatchObject({ type: 'result', is_error: false, result: 'Delivered paragraph 1.' })
  }, 20_000)

  test(`Codex respects the output-token recovery limit over ${transport}`, async () => {
    const { requests, result } = await capture(transport, 'limit')
    expect(requests.map(request => request.transport)).toEqual(Array(4).fill(transport))
    for (const [index, request] of requests.slice(1).entries()) expectContinuation(request, index)
    expect(result).toMatchObject({ type: 'result', is_error: true })
  }, 20_000)

  for (const scenario of ['streamed-tool', 'terminal-tool'] as const) {
    test(`Codex does not continue an output-limited ${scenario} call over ${transport}`, async () => {
      const { requests, result, wroteFile } = await capture(transport, scenario)
      expect(requests.map(request => request.transport)).toEqual([transport])
      expect(result).toMatchObject({ type: 'result', is_error: true })
      expect(wroteFile).toBe(false)
    }, 20_000)
  }
}


const inputContains = (request: Evidence['requests'][number], text: string) =>
  JSON.stringify(request.body.input).includes(text)

for (const transport of ['http', 'websocket'] as const) {
  for (const scenario of ['malformed-json', 'malformed-shape', 'malformed-parseable', 'malformed-arguments-done', 'malformed-incomplete-status'] as const) {
    test(`Codex corrects ${scenario} once without calling the tool over ${transport}`, async () => {
      const { requests, calls, result } = await capture(transport, scenario)
      expect(requests.map(request => request.transport)).toEqual([transport, transport])
      expect(requests[1]!.body.previous_response_id).toBeUndefined()
      expect(inputContains(requests[1]!, 'No call from that response was run.')).toBe(true)
      expect(requests[1]!.body.input.some(item => item.call_id === 'action-call')).toBe(false)
      expect(calls).toEqual([])
      expect(result).toMatchObject({ is_error: false, result: 'The second part is ready.' })
    }, 20_000)
  }

  test(`Codex surfaces an error after a failed tool-call correction over ${transport}`, async () => {
    const { requests, calls, result, assistantText } = await capture(transport, 'malformed-twice')
    expect(requests.map(request => request.transport)).toEqual([transport, transport])
    expect(calls).toEqual([])
    expect(result).toMatchObject({ is_error: true })
    expect(assistantText?.join(' ')).toContain('after one correction attempt')
  }, 20_000)

  for (const scenario of ['malformed-empty', 'malformed-mixed', 'malformed-conflicting-final', 'malformed-terminal-output'] as const) {
    test(`Codex dispatches only the authoritative valid tool call in ${scenario} over ${transport}`, async () => {
      const { requests, calls, result } = await capture(transport, scenario)
      expect(requests.map(request => request.transport)).toEqual([transport, transport])
      expect(calls).toEqual([scenario === 'malformed-conflicting-final' ? 'terminal' : 'empty arguments'])
      expect(requests[1]!.body.input).toContainEqual(expect.objectContaining({
        type: 'function_call_output', call_id: 'action-call',
      }))
      expect(inputContains(requests[1]!, 'No call from that response was run.')).toBe(false)
      if (scenario === 'malformed-mixed') {
        expect(requests[1]!.body.previous_response_id).toBeUndefined()
        expect(requests[1]!.body.input.some(item => item.call_id === 'bad-call')).toBe(false)
        expect(inputContains(requests[1]!, 'Do not repeat calls that already ran.')).toBe(true)
      }
      expect(result).toMatchObject({ is_error: false })
    }, 20_000)
  }

  test(`Codex runs a new valid call issued in the correction over ${transport}`, async () => {
    const { requests, calls, result } = await capture(transport, 'malformed-recovers-action')
    expect(requests.map(request => request.transport)).toEqual([transport, transport, transport])
    expect(calls).toEqual(['corrected'])
    expect(inputContains(requests[1]!, 'No call from that response was run.')).toBe(true)
    expect(requests[2]!.body.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', call_id: 'correction-call',
    }))
    expect(result).toMatchObject({ is_error: false })
  }, 20_000)

  test(`Codex dispatches authoritative raw patch input byte-for-byte over ${transport}`, async () => {
    const { requests, result, patchResult } = await capture(transport, 'malformed-custom-patch')
    expect(requests.map(request => request.transport)).toEqual([transport, transport])
    expect(patchResult).toBe('created by the raw patch\n')
    expect(requests[1]!.body.input).toContainEqual(expect.objectContaining({
      type: 'custom_tool_call', call_id: 'patch-call',
      input: '*** Begin Patch\n*** Add File: unexpected-write.txt\n+created by the raw patch\n*** End Patch',
    }))
    expect(result).toMatchObject({ is_error: false })
  }, 20_000)

  for (const scenario of ['malformed-worker-recovers', 'malformed-worker-exhausts'] as const) {
    test(`Codex settles a worker instruction correctly in ${scenario} over ${transport}`, async () => {
      const { requests, workerInstruction, workerReceiptStates } = await capture(transport, scenario)
      expect(requests.map(request => request.transport)).toEqual(Array(5).fill(transport))
      expect(workerInstruction).toBeTruthy()
      for (const request of requests.slice(2, 4)) {
        expect(JSON.stringify(request.body.input).split(workerInstruction!)).toHaveLength(2)
      }
      expect(inputContains(requests[3]!, 'No call from that response was run.')).toBe(true)
      expect(workerReceiptStates).toEqual([
        'pending', 'prepared', 'submitted', scenario === 'malformed-worker-recovers' ? 'delivered' : 'uncertain',
      ])
    }, 20_000)
  }

  for (const scenario of ['malformed-hosted', 'malformed-transport-cut', 'malformed-terminal-cut', 'malformed-custom-terminal-cut', 'malformed-unpaired-cut'] as const) {
    test(`Codex does not recover ${scenario} over ${transport}`, async () => {
      const { requests, calls, result, wroteFile } = await capture(transport, scenario)
      expect(wroteFile).toBe(false)
      expect(requests.map(request => request.transport)).toEqual([transport])
      expect(calls).toEqual([])
      expect(result).toMatchObject({ is_error: true })
    }, 20_000)
  }
}

for (const transport of ['http', 'websocket'] as const) {
  test(`Persistent build task reads the clock, rests, and receives steering over ${transport}`, async () => {
    const { requests, result, clockStatus } = await capture(transport, 'persistent-build')
    expect(requests.map(request => request.transport)).toEqual([transport, transport, transport])
    expect(requests[0]!.body.reasoning?.effort).toBe('disabled')
    expect(requests[0]!.body.tools?.find(tool => tool.name === 'clock')?.tools?.map(tool => tool.name))
      .toEqual(['curr_time', 'sleep'])
    expect(inputContains(requests[0]!, '<persistent_mode>')).toBe(true)
    expect(inputContains(requests[0]!, 'The task deadline is')).toBe(true)
    expect(clockStatus).toEqual([{ until: expect.any(Number) }, { until: null }])
    const last = requests[2]!
    expect(last.body.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', call_id: 'clock-call-1', output: expect.stringContaining('"interrupted":true'),
    }))
    expect(JSON.stringify(last.body.input).match(/Only fix the tests\./g)).toHaveLength(1)
    expect(result).toMatchObject({ is_error: false, result: 'The second part is ready.' })
  }, 20_000)

  test(`Stop during a Persistent wait sends no follow-up over ${transport}`, async () => {
    const { requests, clockStatus } = await capture(transport, 'persistent-stop')
    expect(requests).toHaveLength(1)
    expect(clockStatus).toEqual([{ until: expect.any(Number) }, { until: null }])
  }, 20_000)

  test(`Persistent reasoning-only continuation accepts steering over ${transport}`, async () => {
    const { requests, result } = await capture(transport, 'persistent-pause')
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests[1]!.body.input).match(/Only fix the tests\./g)).toHaveLength(1)
    expect(result.is_error).toBe(false)
  }, 20_000)
}

for (const scenario of ['persistent-scheduled', 'persistent-goal', 'persistent-extra', 'persistent-disabled', 'persistent-raw'] as const) {
  test(`${scenario} cannot activate Persistent mode`, async () => {
    const { requests, result, clockStatus } = await capture('http', scenario)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.body.reasoning?.effort).not.toBe('disabled')
    expect(requests[0]!.body.tools?.some(tool => tool.name === 'clock')).toBe(false)
    expect(inputContains(requests[0]!, '<persistent_mode>')).toBe(false)
    expect(clockStatus).toHaveLength(scenario === 'persistent-extra' || scenario === 'persistent-disabled' ? 1 : 0)
    expect(result.is_error).toBe(false)
  }, 20_000)
}

test('Astra recovers a stale WebSocket continuation without repeating the sleep', async () => {
  const { requests, clockStatus, rejectedContinuation, result } = await capture('websocket', 'persistent-stale')
  expect(rejectedContinuation).toBe(true)
  expect(requests).toHaveLength(3)
  expect(clockStatus).toEqual([{ until: expect.any(Number) }, { until: null }])
  expect(requests[2]!.body.previous_response_id).toBeUndefined()
  expect(JSON.stringify(requests[2]!.body.input).match(/Only fix the tests\./g)).toHaveLength(1)
  expect(result.is_error).toBe(false)
}, 20_000)

test('Persistent sleep wakes for a real background Script and delivers its selected result once', async () => {
  const { requests, clockStatus, result } = await capture('http', 'persistent-background')
  expect(requests).toHaveLength(3)
  expect(clockStatus).toEqual([{ until: expect.any(Number) }, { until: null }])
  const final = requests[2]!.body.input
  expect(final).toContainEqual(expect.objectContaining({
    type: 'function_call_output', call_id: 'clock-call-1', output: expect.stringContaining('"interrupted":true'),
  }))
  const background = final.filter(item => item.role === 'user' && JSON.stringify(item).includes('<background-code-mode-data>'))
  expect(background).toHaveLength(1)
  expect(JSON.stringify(background[0])).toContain('build-finished-marker')
  expect(result.is_error).toBe(false)
}, 20_000)

test('Astra materializes a pre-output fallback and retains the Persistent transition and continuation', async () => {
  const { requests, result } = await capture('http', 'persistent-fallback')
  expect(requests).toHaveLength(6)
  expect(requests[2]!.body.input).toEqual(requests[1]!.body.input)
  expect(requests[3]!.body.input).toContainEqual({ type: 'configuration_update', reasoning: { effort: 'disabled' } })
  expect(requests[5]!.body.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning?.effort))
    .toEqual(['disabled', 'high'])
  expect(result.is_error).toBe(false)
}, 20_000)


test('a Persistent streaming HTTP 404 retries the same logical step over WebSocket', async () => {
  const { requests, result } = await capture('http', 'persistent-http-404')
  expect(requests.map(request => request.transport)).toEqual(['http', 'websocket'])
  expect(requests[1]!.body.input).toEqual(requests[0]!.body.input)
  expect(requests[1]!.body.reasoning?.effort).toBe('disabled')
  expect(result.is_error).toBe(false)
}, 20_000)


test('the environment can select Persistent on an eligible composer turn', async () => {
  const { requests, result } = await capture('http', 'persistent-env')
  expect(requests).toHaveLength(1)
  expect(requests[0]!.body.reasoning?.effort).toBe('disabled')
  expect(inputContains(requests[0]!, '<persistent_mode>')).toBe(true)
  expect(result.is_error).toBe(false)
}, 20_000)
