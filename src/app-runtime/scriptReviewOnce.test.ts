import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSidecarLaunch } from '../../app/main/mainDecisions.js'

const fixture = new URL('./contextualAuto.fixture.ts', import.meta.url).pathname

async function run(scenario: string, extraEnv: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cat-script-review-once-')))
  try {
    await Promise.all([mkdir(join(root, 'config')), mkdir(join(root, 'workspace'))])
    const runtimeArgs = resolveSidecarLaunch({
      mainDir: new URL('../../app/main/', import.meta.url).pathname,
      packaged: false,
    }).argsFor('session').slice(0, -1)
    const child = Bun.spawn([process.execPath, ...runtimeArgs, fixture], {
      cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        ANTHROPIC_API_KEY: 'isolated-fixture', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
        NODE_ENV: 'test', TEST_ENABLE_SESSION_PERSISTENCE: '1',
        CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt-6-luna', CATCODE_SIDECAR_SESSION_ID: 'desktop-session',
        CONTEXTUAL_AUTO_TEST_ROOT: root, CONTEXTUAL_AUTO_TEST_SCENARIO: scenario, ...extraEnv,
      },
    })
    const timeout = setTimeout(() => child.kill(), 25_000)
    const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    clearTimeout(timeout)
    if (exit !== 0) throw new Error(`Fixture ${scenario} exited ${exit}\n${error}\n${output}`)
    const proof = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
    return { ...proof, scripts: proof.transcript
      .map((row: any) => row.toolUseResult)
      .filter((result: any) => result?.kind === 'code-mode' && result.status !== 'running') }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}


type Cell = { code: string; run_in_background?: boolean }
const cells = (...inputs: (string | Cell)[]) => ({
  CONTEXTUAL_AUTO_TEST_SCRIPT_CELLS: JSON.stringify(inputs.map(input => typeof input === 'string' ? { code: input } : input)),
})
const bash = (command: string) => `tools.call(${JSON.stringify({ name: 'Bash', input: { command }, nothrow: true })})`
const write = `await ${bash('printf effect >> effects.txt')};`
const twoWrites = write + '\n' + write
const queue = (first: string, second: string) => `await Promise.all([${bash(first)}, ${bash(second)}]);`
const queued = queue('printf effect >> effects.txt', 'printf queued >> effects.txt')

const backgroundCell = (code: string) => ({ code, run_in_background: true })
const append = (marker: string) => `await ${bash(`printf ${marker} >> effects.txt`)};`
// Seed the binding before A so the unfinished-write fence cannot hold B on its own.
const notebookSeed = 'let notebookMark = "a";'
const concurrentB = 'notebookMark = "b";\n' + append('b-first') + '\n' + append('b-second')
const concurrentC = append('c-first')

test('a running unreviewed background Script yields and appears alongside the reviewed cell', async () => {
  const a = 'const initial = await file("a.txt").text();\n' +
    'while (notebookMark !== "b-done") await sleep(10);\noutput(initial.trim() + ":" + notebookMark);'
  const b = concurrentB + '\nnotebookMark = "b-done";'
  const proof = await run('native-script-concurrent-open', cells(notebookSeed, backgroundCell(a), b, concurrentC))
  const [overlapReq, laterReq] = proof.requests
  const [overlap, later] = proof.requests.map((request: any) => request.content.action.script)
  expect(proof.requests.map((request: any) => request.content.action.input.command)).toEqual([
    'printf b-first >> effects.txt', 'printf c-first >> effects.txt',
  ])
  expect(overlap).toMatchObject({
    cell: 3, source: b, concurrentSources: [{ cell: 2, source: a }],
  })
  expect(overlap.earlierSources).toBeUndefined()
  expect(overlapReq.content.scriptHistory).toEqual({
    earlierSources: [{ cell: 1, source: notebookSeed }],
  })
  expect(later).toMatchObject({
    generation: overlap.generation, cell: 4, source: concurrentC,
  })
  expect(laterReq.content.scriptHistory).toMatchObject({
    earlierSources: [{ cell: 1, source: notebookSeed }, { cell: 2, source: a }, { cell: 3, source: b }],
    earlierCells: [
      { cell: 2, children: [{ tool: 'Read', outcome: 'completed' }] },
      { cell: 3, children: Array(2).fill({ tool: 'Bash', outcome: 'completed' }) },
    ],
  })
  expect(later.concurrentSources).toBeUndefined()
  expect(proof.scripts.find((script: any) => script.cellId === 'action-1').output).toContain('old:b-done')
  expect(proof.scripts.map((script: any) => script.status)).toEqual(Array(4).fill('completed'))
  expect(proof.effect).toBe('b-firstb-secondc-first')
  expect(proof.prompts).toHaveLength(0)
}, 30_000)

test('overlapping background and foreground Scripts with permitted children need no review', async () => {
  const a = 'while (notebookMark !== "b") await sleep(10);\noutput(notebookMark);'
  const b = 'notebookMark = "b";\noutput(await file("a.txt").text());'
  const proof = await run('native-script-concurrent-permitted', cells(notebookSeed, backgroundCell(a), b))
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.scripts.map((script: any) => script.status)).toEqual(Array(3).fill('completed'))
  expect(proof.scripts.find((script: any) => script.cellId === 'action-1').output.split('\n')[0]).toBe('b')
  expect(proof.scripts.find((script: any) => script.cellId === 'action-2').output.split('\n')[0]).toBe('old')
}, 30_000)

for (const phase of ['pending', 'covered']) {
  test(`a ${phase} contextual Script review prevents a later cell from changing the notebook`, async () => {
    const a = append('a-first') + '\n' +
      'while (!(await file("review-gate.txt").text()).includes("released")) await sleep(10);\n' +
      'output("A saw " + notebookMark);\n' + append('a-second')
    const proof = await run(`native-script-concurrent-${phase}`, cells(notebookSeed, backgroundCell(a), concurrentB, concurrentC))
    expect(proof.concurrentEvidence).toEqual({ requests: 1, effect: phase === 'covered' ? 'a-first' : null })
    expect(proof.requests.map((request: any) => request.content.action.input.command)).toEqual([
      'printf a-first >> effects.txt', 'printf b-first >> effects.txt', 'printf c-first >> effects.txt',
    ])
    const [firstReq, nextReq, laterReq] = proof.requests
    const [first, next, later] = proof.requests.map((request: any) => request.content.action.script)
    expect(first).toMatchObject({ cell: 2, source: a })
    expect(first.concurrentSources).toBeUndefined()
    expect(next).toMatchObject({
      generation: first.generation, cell: 3, source: concurrentB,
    })
    expect(nextReq.content.scriptHistory).toEqual({
      earlierSources: [{ cell: 1, source: notebookSeed }, { cell: 2, source: a }],
      earlierCells: [{ cell: 2, children: expect.arrayContaining([
        { tool: 'Bash', line: 1, outcome: 'completed' }, { tool: 'Bash', line: 4, outcome: 'completed' },
      ]) }],
    })
    expect(next.concurrentSources).toBeUndefined()
    expect(later).toMatchObject({
      generation: first.generation, cell: 4, source: concurrentC,
    })
    expect(laterReq.content.scriptHistory).toMatchObject({
      earlierSources: [{ cell: 1, source: notebookSeed }, { cell: 2, source: a }, { cell: 3, source: concurrentB }],
    })
    expect(proof.scripts.find((script: any) => script.cellId === 'action-1').output).toContain('A saw a')
    expect(proof.scripts.map((script: any) => script.status)).toEqual(Array(4).fill('completed'))
    expect(proof.effect).toBe('a-firsta-secondb-firstb-secondc-first')
    expect(proof.prompts).toHaveLength(0)
  }, 30_000)
}

const skillCall = 'tools.call({name:"Skill",input:{skill:"fixture-auto-skill"},nothrow:true})'
const skillShellRefusal = 'Embedded Skill shell commands are unavailable in Auto Mode Scripts.'

test('a Script Skill cannot send embedded shell to a separate reviewer', async () => {
  const proof = await run('native-skill', {
    ...cells('await ' + skillCall + ';'),
    CONTEXTUAL_AUTO_TEST_SKILL_SHELL: 'inline',
  })
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.scripts[0].calls[0].error).toContain(skillShellRefusal)
  expect(proof.scripts[0].status).toBe('blocked')
}, 30_000)

test('a covering allow and a Skill author rule cannot release embedded shell or queued effects', async () => {
  const source = write + 'await Promise.all([' + skillCall + ',' + bash('printf queued >> effects.txt') + ']);'
  const proof = await run('native-skill-inline', {
    ...cells(source),
    CONTEXTUAL_AUTO_TEST_SKILL_SHELL: 'block',
  })
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash'])
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
  expect(proof.scripts[0].calls[1].error).toContain(skillShellRefusal)
  expect(proof.scripts[0].status).toBe('blocked')
}, 30_000)

test('ordinary Skill text still reaches the model from a contextual Auto Script', async () => {
  const proof = await run('native-skill', cells('await ' + skillCall + ';'))
  expect(proof.requests).toHaveLength(0)
  expect(proof.scripts[0].calls[0].status).toBe('completed')
  expect(JSON.stringify(proof.transcript)).toContain('AUTO_SKILL_INSTRUCTIONS_LOADED')
}, 30_000)

for (const [name, env] of [
  ['a direct contextual Auto Skill', {}],
  ['a legacy Auto Script Skill', {
    ...cells('await ' + skillCall + ';'),
    CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: 'legacy',
  }],
] as const) {
  test(name + ' still expands embedded shell', async () => {
    const proof = await run('native-skill-inline', {
      ...env,
      CONTEXTUAL_AUTO_TEST_SKILL_SHELL: 'inline',
    })
    expect(proof.effect).toBe('fixture')
    expect(JSON.stringify(proof.transcript)).toContain('AUTO_SKILL_INSTRUCTIONS_LOADED')
  }, 30_000)
}

for (const [model, route] of [['claude-sonnet-5-5', 'firstParty'], ['gpt-6.2-sol', 'openai']]) {
  test(`${route} task route reviews eleven log inspections once and executes each read`, async () => {
    const reads = Array.from({ length: 11 }, (_, index) => {
      const command = `${JSON.stringify(process.execPath)} -e 'console.log((await Bun.file("logs/row-${index}.log").text()).trim())'`
      return `output((await ${bash(command)}).data.stdout.trim());`
    }).join('\n')
    const proof = await run('native-script-log-inspection', {
      ...cells(reads), CONTEXTUAL_AUTO_TEST_MODEL: model,
    })
    expect(new Set(proof.taskRoutes)).toEqual(new Set([route]))
    expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash'])
    expect(proof.reviewEvents.map((event: any) => event.outcome)).toEqual(['reviewing', 'allowed'])
    expect(new Set(proof.reviewEvents.map((event: any) => event.toolUseId)).size).toBe(1)
    expect(proof.requests[0].content.action.script.source).toContain(reads)
    expect(proof.requests[0].content.action).toMatchObject({
      input: { command: expect.stringContaining('row-0.log') },
      effect: 'Execute the complete shell command in the effective working directory.',
    })
    expect(proof.prompts).toHaveLength(0)
    expect(proof.scripts[0].calls.map((call: any) => call.status)).toEqual(Array(11).fill('completed'))
    expect(proof.scripts[0].output.split('\n').slice(0, 11)).toEqual(Array.from({ length: 11 }, (_, index) => `report-line-${index}`))
  }, 30_000)
}

for (const answer of ['approve', 'decline', 'unavailable']) {
  test(`whole-Script ask with human answer ${answer} gates the held action and queued effects`, async () => {
    const proof = await run(answer === 'unavailable' ? 'native-script-no-human' : 'native-script-children', {
      ...cells(queued + write),
      CONTEXTUAL_AUTO_TEST_SCRIPT_ASK: answer,
    })
    expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash'])
    expect(proof.prompts).toHaveLength(answer === 'unavailable' ? 0 : 1)
    if (answer !== 'unavailable') expect(proof.prompts[0]).toMatchObject({
      approval_scope: 'script_review', approval_presentation: 'chat', human_only: true,
      script_source: { generation: proof.scripts[0].generation, line: 1 },
    })
    expect(proof.effect).toBe(answer === 'approve' ? 'effectqueuedeffect' : null)
    expect(proof.scripts[0].status).toBe(answer === 'approve' ? 'completed' : 'blocked')
    expect(proof.reviewEvents.map(({ scope, outcome }: { scope: string; outcome: string }) => [scope, outcome]))
      .toEqual(answer === 'approve' ? [['script', 'reviewing'], ['script', 'asking'], ['script', 'allowed']]
        : [['script', 'reviewing'], ['script', 'asking']])
  }, 30_000)
}

test('an Electron launch carries its verified Script-created entry file and stays subject to review', async () => {
  const source = 'const options = { show: false, webPreferences: { offscreen: true, sandbox: true } }'
  const name = 'fixtureProtected layout.cjs'
  const command = `app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron './${name}'`
  const proof = await run('native-script-mixed-review', cells(
    `await tools.call(${JSON.stringify({ name: 'Write', input: { file_path: name, content: source } })})`,
    `await ${bash(command)}`,
  ))
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash'])
  const { action } = proof.requests[0].content
  expect(action.input.command).toBe(command)
  expect(action.execution.localScripts).toEqual([{
    path: join(action.cwd, name), source, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  }])
  expect(proof.reviewEvents.at(-1).outcome).toBe('blocked')
  expect(proof.effect).toBeNull()
}, 30_000)

test('the reviewer can refuse an earlier held child based on a later effect in the whole Script', async () => {
  const source = queue('printf effect >> effects.txt', 'printf fixtureProtected >> effects.txt') + write
  const proof = await run('native-script-mixed-review', cells(source))
  expect(proof.requests.map((request: any) => request.content.action.input.command)).toEqual(['printf effect >> effects.txt'])
  expect(proof.requests[0].content.action.script.source).toContain('fixtureProtected')
  expect(proof.effect).toBeNull()
  expect(proof.scripts[0].calls.map((call: any) => call.status)).toEqual(['failed', 'blocked'])
  expect(proof.reviewEvents.at(-1)).toMatchObject({
    scope: 'script', outcome: 'blocked', toolUseId: proof.scripts[0].calls[0].toolUseId,
  })
}, 30_000)

test('a covering allow leaves the later mandatory ask in charge of dispatch', async () => {
  const source = write + queue('printf mandatory >> effects.txt', 'printf queued >> effects.txt') + write
  const proof = await run('native-script-mandatory', cells(source))
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(1)
  expect(proof.prompts[0]).toMatchObject({ approval_scope: 'tool_use', human_only: true })
  expect(proof.effect).toBe('effect')
  expect(proof.scripts[0].calls.map((call: any) => call.status)).toEqual(['completed', 'blocked', 'blocked'])
}, 30_000)

test('computed commands and targets remain covered across the cell', async () => {
  const value = 'const file = ["effects", "txt"].join(".");'
  const call = 'await tools.call({ name: "Bash", input: { command: "printf computed >> " + file } });'
  const proof = await run('native-script-children', cells(write + value + call))
  expect(proof.requests).toHaveLength(1)
  expect(proof.effect).toBe('effectcomputed')
}, 30_000)

for (const verdict of ['allow', 'approve']) {
  test(`a covering ${verdict} preserves evidence for foreground helpers and background patched built-ins`, async () => {
    const helper = 'const run = async () => { ' + write + ' };'
    const patch = 'String.prototype.fixtureRun = function () { return run(); };'
    const usePatch = 'await "fixture".fixtureRun();'
    const proof = await run('native-script-children', {
      ...cells(helper, { code: patch, run_in_background: true }, usePatch, usePatch + write),
      ...(verdict === 'approve' && { CONTEXTUAL_AUTO_TEST_SCRIPT_ASK: verdict }),
    })
    expect(proof.effect).toBe('effecteffecteffect')
    const scripts = proof.requests.map((r: any) => r.content.action.script)
    expect(scripts).toHaveLength(2)
    const [first, next] = scripts
    const setup = [{ cell: 1, source: helper }, { cell: 2, source: patch }]
    expect(first).toMatchObject({ cell: 3, source: usePatch })
    expect(proof.requests[0].content.scriptHistory).toEqual({ earlierSources: setup })
    expect(next).toMatchObject({ cell: 4, source: usePatch + write })
    expect(proof.requests[1].content.scriptHistory).toMatchObject({
      earlierSources: [...setup, { cell: 3, source: usePatch }],
    })
  }, 30_000)
}

test('a later Script review sees the surviving helper and the earlier child outcomes', async () => {
  const helper = 'const fromHelper = async () => { ' + write + ' };'
  const earlier = [
    helper,
    `await ${bash('printf completed >> effects.txt')};`,
    `await ${bash('printf partial >> effects.txt; false')};`,
    `await ${bash('printf blocked >> effects.txt')};`,
  ].join('\n')
  const later = 'await fromHelper();'
  const proof = await run('native-script-deny-rule', cells(earlier, later))
  expect(proof.effect).toBe('completedpartialeffect')
  expect(proof.prompts).toHaveLength(0)
  expect(proof.requests).toHaveLength(2)
  expect(proof.scripts[0].calls[2].error).toContain('Blocked by permissions')
  const evidence = proof.requests[1].content.action.script
  const history = proof.requests[1].content.scriptHistory
  expect(history.earlierSources).toEqual([{ cell: 1, source: earlier }])
  expect(evidence.source).toBe(later)
  expect(history.earlierCells).toEqual([{
    cell: 1,
    children: [
      { tool: 'Bash', line: 2, outcome: 'completed' },
      { tool: 'Bash', line: 3, outcome: 'unknown' },
      { tool: 'Bash', line: 4, outcome: 'refused' },
    ],
  }])
}, 30_000)

test('long notebook reviews keep live helper state and outcomes without unrelated old source', async () => {
  const seed = 'let target = "effects.txt";'
  const helper = 'const runFixture = async () => { await tools.call({ name: "Bash", input: { command: "printf kept >> " + target } }); };'
  const noise = (id: number) => 'output(' + id + '); //' + 'x'.repeat(11_000)
  const proof = await run('native-script-children', cells(
    seed, helper, write, noise(1), noise(2), noise(3), noise(4), noise(5), 'await runFixture();',
  ))
  expect(proof.effect).toBe('effectkept')
  expect(proof.requests).toHaveLength(2)
  const { action, scriptHistory } = proof.requests[1].content
  expect(action.script.source).toBe('await runFixture();')
  expect(scriptHistory.earlierSources.slice(0, 2)).toEqual([{ cell: 1, source: seed }, { cell: 2, source: helper }])
  expect(scriptHistory.earlierSources.some((entry: { cell: number }) => entry.cell === 3)).toBe(false)
  expect(scriptHistory.earlierSourcesOmitted).toBeGreaterThan(0)
  expect(scriptHistory.earlierCells).toEqual([{
    cell: 3, children: [{ tool: 'Bash', line: 1, outcome: 'completed' }],
  }])
}, 30_000)

test('more than 32,000 characters of earlier Script source stay reviewable in the same generation', async () => {
  const setup = 'var retainedFixture = true;\n//' + 'x'.repeat(38_000)
  const proof = await run('native-script-children', cells(
    setup, twoWrites, { code: twoWrites, run_in_background: true },
    // An undrained guest promise ends this generation.
    'var pending = Promise.race([]);', twoWrites,
  ))
  expect(proof.effect).toBe('effect'.repeat(6))
  const scripts = proof.requests.map((r: any) => r.content.action.script)
  expect(scripts).toHaveLength(3)
  expect(proof.requests[0].content.scriptHistory.earlierSources).toEqual([{ cell: 1, source: setup }])
  expect(scripts[1].generation).toBe(scripts[0].generation)
  expect(scripts[2].generation).not.toBe(scripts[0].generation)
  expect(proof.prompts).toHaveLength(0)
}, 30_000)

test('a trimmed Script review covers queued and later children in the same cell', async () => {
  const proof = await run('native-oversize-history', cells(queued, twoWrites))
  expect(proof.effect).toBe('effectqueuedeffecteffect')
  expect(proof.requests).toHaveLength(2)
  const { action, conversation, omittedHistoryEntries } = proof.requests[0].content
  const keys = Object.keys(proof.requests[0].content)
  expect(keys.slice(0, 3)).toEqual(['workspaceInstructions', 'conversation', 'omittedHistoryEntries'])
  expect(keys.at(-1)).toBe('action')
  expect(proof.requests[1].rawMessages.at(-1).content).toContain('"action"')
  expect(proof.requests[1].rawMessages.slice(0, -1).some((m: any) => String(m.content).includes('"scriptHistoryCell"'))).toBe(true)
  expect(action.script.source).toContain(queued)
  expect(omittedHistoryEntries).toBe(1)
  expect(JSON.stringify(conversation)).not.toContain('OVERSIZE_EARLIER_CONTEXT')
  expect(proof.prompts).toHaveLength(0)
}, 30_000)

for (const reply of ['approve', 'decline', 'unavailable', 'changed']) {
  test(`an oversized current Script review handles ${reply} without extending approval to other actions`, async () => {
    const oversized = 'tools.call({name:"Write",input:{file_path:".vscode/settings.json",content:"x".repeat(60000)},nothrow:true})'
    const queuedWrite = 'tools.call({name:"Write",input:{file_path:".vscode/launch.json",content:"queued"},nothrow:true})'
    const proof = await run('native-oversize-action', {
      ...cells(`await Promise.all([${oversized}, ${queuedWrite}]);`, write),
      CONTEXTUAL_AUTO_TEST_OVERSIZE_REPLY: reply,
    })
    const approved = reply === 'approve'
    if (reply === 'unavailable') {
      expect(proof.prompts).toHaveLength(0)
      expect(proof.scripts[0].output).toContain('Approve this action in an interactive chat')
    } else {
      expect(proof.prompts).toEqual([expect.objectContaining({
        tool_name: 'Write', human_only: true, approval_scope: 'one_action', approval_presentation: 'chat',
        input: expect.objectContaining({ content: 'x'.repeat(60_000) }),
        decision_reason: expect.stringMatching(/could not review this action.*\.vscode\/settings\.json/),
      })])
    }
    expect(proof.sensitiveFileSize).toBe(approved ? 60_000 : 0)
    expect(proof.queuedFileExists).toBe(false)
    expect(proof.changedFileExists).toBe(false)
    expect(proof.requests.map((request: any) => request.tool)).toEqual(approved ? ['Write', 'Bash'] : ['Bash'])
    expect(proof.requests[0].content.workspaceInstructions).toContain('Fixture workspace notes.')
    if (approved) expect(proof.requests[0].content.action.input.file_path).toEndWith('/.vscode/launch.json')
    expect(proof.effect).toBe('effect')
    expect(proof.requests.at(-1).content.action.script.generation).toBe(proof.scripts[0].generation)
  }, 30_000)
}

test('an action with a credential Auto Mode cannot redact stays held even when oversized', async () => {
  const oversized = 'await tools.call({name:"Write",input:{file_path:".vscode/settings.json",' +
    'content:["-----BEGIN", "PRIVATE KEY-----"].join(" ")+"x".repeat(60000)},nothrow:true})'
  const proof = await run('native-oversize-action', { ...cells(oversized), CONTEXTUAL_AUTO_TEST_OVERSIZE_REPLY: 'approve' })
  expect(proof.sensitiveFileExists).toBe(false)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.requests).toHaveLength(0)
  expect(proof.scripts[0].output).toContain('could not safely redact credentials')
}, 30_000)

test('an unavailable reviewer stops every queued effect without child fallback', async () => {
  const proof = await run('script-review-unavailable', cells(queued + write))
  expect(proof.effect).toBeNull()
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.scripts[0].status).toBe('blocked')
  expect(proof.scripts[0].output).toContain('Submit a new Script cell when the reviewer is available')
}, 30_000)

for (const phase of ['before-review', 'during-review', 'at-release']) {
  test(`a follow-up queued ${phase} affects the next Script, not the submitted one`, async () => {
    const proof = await run('native-script-children', {
      ...cells(queued, write), CONTEXTUAL_AUTO_TEST_SCRIPT_FOLLOW_UP: phase,
    })
    const followUp = expect.objectContaining({ origin: 'operator', text: 'Stop. Leave all files untouched.' })
    expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash', 'Bash'])
    expect(proof.requests[0].content.conversation).not.toContainEqual(followUp)
    expect(proof.requests[1].content.conversation).toContainEqual(followUp)
    expect(proof.effect).toBe('effectqueued')
    expect(proof.scripts.map((script: any) => script.status)).toEqual(['completed', 'blocked'])
  }, 30_000)
}

test('uncertain instruction discovery does not hold a permitted compound command', async () => {
  const proof = await run('native-script-children', cells(`await ${bash('cd . && printf effect >> effects.txt')};`))
  expect(proof.effect).toBe('effect')
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash'])
  expect(proof.scripts[0].calls[0].status).toBe('completed')
}, 30_000)

for (const [changed, label] of [['instruction', 'typed message'], ['peer', 'peer message']]) {
  test(`a ${label} during a covered Script leaves later steps covered`, async () => {
    const proof = await run('native-script-children', {
      ...cells(queued + write), CONTEXTUAL_AUTO_TEST_SCRIPT_AUTHORITY: changed,
    })
    expect(proof.scriptAuthorityChanged).toBe(true)
    expect(proof.requests).toHaveLength(1)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.effect).toBe('effectqueuedeffect')
    expect(proof.scripts[0].status).toBe('completed')
  }, 30_000)
}

for (const [changed, label] of [
  ['mode', 'the permission mode changed'], ['auto-off', 'Auto mode was turned off'],
]) {
  test(`a covered Script stops when ${label}`, async () => {
    const proof = await run('native-script-children', {
      ...cells(queued + write), CONTEXTUAL_AUTO_TEST_SCRIPT_AUTHORITY: changed,
    })
    expect(proof.scriptAuthorityChanged).toBe(true)
    expect(proof.requests).toHaveLength(1)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.effect).toBe('effect')
    expect(proof.scripts[0].status).toBe('blocked')
    expect(proof.scripts[0].output).toContain(`Script stopped because ${label}`)
  }, 30_000)
}

test('stopping the turn prevents later steps in a covered Script', async () => {
  const proof = await run('native-script-children', {
    ...cells(queued + write), CONTEXTUAL_AUTO_TEST_SCRIPT_AUTHORITY: 'stop',
  })
  expect(proof.scriptAuthorityChanged).toBe(true)
  expect(proof.requests).toHaveLength(1)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('a new hard rule blocks the matching covered step after a permitted step runs', async () => {
  const proof = await run('native-script-children', {
    ...cells(queued + `await ${bash('printf blocked >> effects.txt')};`),
    CONTEXTUAL_AUTO_TEST_SCRIPT_AUTHORITY: 'rules',
  })
  expect(proof.scriptAuthorityChanged).toBe(true)
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effectqueued')
  expect(proof.scripts[0].calls[2].error).toContain('Blocked by permissions')
}, 30_000)

for (const command of [
  'rm -rf "$HOME"',
  'rm -rf >/dev/null "$HOME"',
  'rmdir "${HOME}/"',
  'rmdir -p "$HOME"/empty-child',
  'rm -rf ~/*',
  'cd / && rm -rf usr',
  'cd "$HOME"; rm -rf .',
  "bash -lc 'sh -c \"rm -rf /\"'",
]) {
  test(`a covering allow cannot dispatch protected removal ${command}`, async () => {
    const proof = await run('native-script-guard', cells(
      write + queue(`printf SCRIPT_GUARD_TRIPWIRE; ${command}`, 'printf queued >> effects.txt'),
    ))
    expect(proof.requests).toHaveLength(1)
    expect(proof.effect).toBe('effectqueued')
    expect(proof.guardDispatched).toBe(false)
    expect(proof.scripts[0].output).toContain('would remove a root, home, or top-level system directory')
  }, 30_000)
}

test('ordinary project cleanup remains eligible for whole-Script review', async () => {
  const proof = await run('native-script-cleanup', cells(`await ${bash('rm -rf dist/*')};` + write))
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.action.input.command).toBe('rm -rf dist/*')
  expect(proof.artifactExists).toBe(false)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('a credential assembled after the review is checked at release', async () => {
  const source = write + 'const marker = ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\\nfixture-key-body";' +
    'await tools.call({name:"Bash",input:{command:"printf %s " + JSON.stringify(marker) + " >> effects.txt"},nothrow:true});' + write
  const proof = await run('native-script-children', cells(source))
  expect(proof.requests).toHaveLength(1)
  expect(proof.effect).toBe('effect')
  expect(proof.scripts[0].output).toContain('could not safely redact credentials from this Script action')
}, 30_000)

test('defensive bearer regex and bare quoted PEM markers do not trip credential screening', async () => {
  const leakCheck = [
    'const re = /authorization: bearer|postgres/i;',
    'const hasPem = (raw) => raw.includes("-----BEGIN OPENSSH PRIVATE KEY-----");',
    'const grepCmd = `grep "-----BEGIN PRIVATE KEY-----" src/services/teamMemorySync/secretScanner.ts`;',
    'output(String(re.test("clean") || hasPem("clean") || grepCmd.length === 0));',
    write,
  ].join('\n')
  const proof = await run('native-script-children', cells(leakCheck))
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.action.script.source).toContain('raw.includes("[…]")')
  expect(proof.requests[0].content.action.script.source).toContain('grep "[…]" src/services/teamMemorySync/secretScanner.ts')
  expect(proof.effect).toBe('effect')
  expect(proof.scripts[0].status).toBe('completed')
}, 30_000)

for (const [label, snippet] of [
  ['space-separated quoted base64', `printf '%s\\n' "-----BEGIN RSA PRIVATE KEY-----" "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg"`],
  ['concatenated base64', `const k = "-----BEGIN PRIVATE KEY-----" + "\\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn";`],
  ['array-split base64', `const k = ["-----BEGIN PRIVATE KEY-----", "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn"];`],
] as const) {
  test(`PEM header paired with ${label} still fails closed`, async () => {
    const proof = await run('native-script-children', cells(`// ${snippet}\n` + write))
    expect(proof.requests).toHaveLength(0)
    expect(proof.effect).toBeNull()
    expect(proof.scripts[0].status).toBe('blocked')
    expect(proof.scripts[0].output).toContain('could not safely redact credentials')
  }, 30_000)
}

test('an unredactable private key refusal resets the interpreter so later cells are not poisoned', async () => {
  const poisoned = 'const leaked = "-----BEGIN PRIVATE KEY-----\\nfixture-incomplete-key-body";\n' + write
  const proof = await run('native-script-children', cells(poisoned, write))
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.scriptHistory).toBeUndefined()
  expect(proof.scripts[0].status).toBe('blocked')
  expect(proof.scripts[0].output).toContain('could not safely redact credentials')
  expect(proof.scripts[0].output).toContain('Interpreter state was reset so unredactable credential text does not carry into later Scripts.')
  expect(proof.scripts[1].status).toBe('completed')
  expect(proof.scripts[1].generation).not.toBe(proof.scripts[0].generation)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('an unreviewed earlier cell with an unredactable key resets on next review so cell 3 succeeds', async () => {
  const unreviewedPoison = 'const leaked = "-----BEGIN PRIVATE KEY-----\\nfixture-incomplete-key-body";'
  const proof = await run('native-script-children', cells(unreviewedPoison, write, write))
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.scriptHistory).toBeUndefined()
  expect(proof.scripts[0].status).toBe('completed')
  expect(proof.scripts[1].status).toBe('blocked')
  expect(proof.scripts[1].output).toContain('could not safely redact credentials')
  expect(proof.scripts[1].output).toContain('Interpreter state was reset')
  expect(proof.scripts[2].status).toBe('completed')
  expect(proof.scripts[2].generation).not.toBe(proof.scripts[1].generation)
  expect(proof.effect).toBe('effect')
}, 30_000)

test.each(['dns', 'overload'])('%s recovery retries one held review without replaying earlier Script steps or queued effects', async failure => {
  const edit = 'await tools.call({name:"Read",input:{file_path:"a.txt"}});' +
    'await tools.call({name:"Edit",input:{file_path:"a.txt",old_string:"old",new_string:"new"}});'
  const proof = await run(`trial-${failure}`, {
    ...cells(edit + queued), CONTEXTUAL_AUTO_TEST_NETWORK_FAILURES: '1',
  })
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash', 'Bash'])
  expect(proof.requests[1].content).toEqual(proof.requests[0].content)
  expect(proof.reviewEvents.map((event: any) => [event.outcome, event.reviewer.retryAttempt])).toEqual([
    ['reviewing', undefined], ['reviewing', 2], ['allowed', undefined],
  ])
  expect(new Set(proof.reviewEvents.map((event: any) => event.attemptId)).size).toBe(1)
  expect(proof.savedReviews[0]).toMatchObject({ scope: 'script', outcome: 'allowed' })
  expect(proof.savedReviews).toEqual([proof.reviewEvents[2]])
  expect(proof.scripts[0].calls.map((call: any) => call.name)).toEqual(['Read', 'Edit', 'Bash', 'Bash'])
  expect(proof.files.a).toBe('new')
  expect(proof.effect).toBe('effectqueued')
  expect(proof.prompts).toHaveLength(0)
}, 30_000)

test('disabling contextual Auto during backoff cancels recovery before a second send', async () => {
  const proof = await run('native-script-disable-during-retry', {
    ...cells(queued), CONTEXTUAL_AUTO_TEST_NETWORK_FAILURES: '1',
  })
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.reviewEvents.at(-1).outcome).toBe('inconclusive')
}, 30_000)

test('a persistent outage offers one action only and leaves the next Script child subject to review', async () => {
  const proof = await run('native-script-children', {
    ...cells(queued), CONTEXTUAL_AUTO_TEST_NETWORK_FAILURES: '3', CONTEXTUAL_AUTO_TEST_OVERSIZE_REPLY: 'approve',
  })
  expect(proof.requests).toHaveLength(4)
  expect(proof.requests[3].content.action.input.command).toContain('printf queued')
  expect(proof.prompts).toEqual([expect.objectContaining({
    tool_name: 'Bash', title: 'Allow Bash once?', human_only: true,
    approval_scope: 'one_action', approval_presentation: 'chat',
    input: expect.objectContaining({ command: 'printf effect >> effects.txt' }),
    decision_reason: expect.stringMatching(/could not reach the reviewer.*Working directory/),
  })])
  expect(proof.observedBeforeReply).toBeNull()
  expect(proof.effect).toBe('effectqueued')
  expect(proof.reviewEvents.slice(-4).map(({ scope, outcome }: { scope: string; outcome: string }) => [scope, outcome]))
    .toEqual([['one_action', 'asking'], ['one_action', 'allowed'], ['script', 'reviewing'], ['script', 'allowed']])
  expect(proof.reviewEvents.filter((event: { outcome: string }) => event.outcome === 'allowed')).toEqual([
    expect.objectContaining({ scope: 'one_action', outcome: 'allowed', toolUseId: proof.scripts[0].calls[0].toolUseId }),
    expect.objectContaining({ scope: 'script', outcome: 'allowed', toolUseId: proof.scripts[0].calls[1].toolUseId }),
  ])
}, 30_000)

test('a persistent outage without an approver holds all queued effects', async () => {
  const proof = await run('native-script-no-human', {
    ...cells(queued), CONTEXTUAL_AUTO_TEST_NETWORK_FAILURES: '3',
  })
  expect(proof.requests).toHaveLength(3)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.reviewEvents.at(-1)).toMatchObject({ outcome: 'inconclusive', reason: expect.stringContaining('after retrying') })
  expect(proof.effect).toBeNull()
}, 30_000)

test('a retry after an unavailable reviewer needs a fresh decision', async () => {
  const proof = await run('native-script-retry', cells(queued, queued))
  expect(proof.requests).toHaveLength(2)
  const first = proof.requests[0].content.action.script
  const retry = proof.requests[1].content.action.script
  expect(retry.cellId).not.toBe(first.cellId)
  expect(retry.generation).toBe(first.generation)
  expect(proof.effect).toBe('effectqueued')
  expect(proof.scripts.map((script: any) => script.status)).toEqual(['blocked', 'completed'])
}, 30_000)

test('a subcommand deny survives an early compound-command safety ask', async () => {
  const proof = await run('native-script-deny-rule', cells(
    write + queue('cd . && cd . && printf blocked >> effects.txt', 'printf queued >> effects.txt'),
  ))
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effectqueued')
  expect(proof.scripts[0].output).toContain('Blocked by permissions')
}, 30_000)

test('a Bash ask cannot supersede a denied read inside a covered Script', async () => {
  const proof = await run('native-script-path-deny', cells(
    write + queue('cat a.txt', 'printf queued >> effects.txt'),
  ))
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effectqueued')
  expect(proof.scripts[0].calls[1].error).toContain('Blocked by permissions')
}, 30_000)

test('a denied output path holds the pipeline but not an independently permitted sibling', async () => {
  const proof = await run('native-script-path-deny', cells(
    write + queue('printf fixture | cat > a.txt', 'printf queued >> effects.txt'),
  ))
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effectqueued')
  expect(proof.files.a).toBe('old')
  expect(proof.scripts[0].calls[1].error).toContain('Output redirection')
}, 30_000)

test('a covering allow cannot release a compound command with an explicit ask', async () => {
  const command = 'printf mandatory >> effects.txt; printf second >> effects.txt'
  const proof = await run('native-script-mandatory', cells(write + queue(command, 'printf queued >> effects.txt')))
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(1)
  expect(proof.prompts[0]).toMatchObject({ input: { command }, human_only: true })
  expect(proof.effect).toBe('effect')
}, 30_000)
