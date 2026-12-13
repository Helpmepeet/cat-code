import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeModeResult } from '../tools/REPLTool/codeModeHost.js'

type Evidence = {
  transcript: { toolUseResult?: CodeModeResult; isVirtual?: boolean }[]
  lateFrames: { tool_use_result?: CodeModeResult }[]
  inputs: { tool_name: string; tool_use_id: string; tool_response: Record<string, unknown> }[]
  requests: unknown[]
  hookEvents: unknown[]
  archive?: string
  liveTaskOutputs: unknown[]
  persistedSelection: string | null
  selectionFiles: string[]
  hookPathExisted: string | null
  changedFile: string | null
  pixel?: string
  document?: string
  requestsWhileReviewing?: unknown[]
}

const secret = 'fixture-sensitive-marker'

async function execute(scenario: string, check: (evidence: Evidence) => void): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-output-hook-')))
  const workspace = join(root, 'workspace')
  const config = join(root, 'config')
  try {
    await Promise.all([mkdir(workspace), mkdir(config)])
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModeOutputHook.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential',
        CLAUDE_CODE_USE_OPENAI: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCENARIO: scenario },
    })
    const timer = setTimeout(() => child.kill(), 12000)
    try {
      const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      if (exit !== 0) throw new Error(`Code Mode output hook fixture failed (${exit}): ${stderr}\n${stdout}`)
    } finally { clearTimeout(timer) }
    check(JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')))
  } finally { await rm(root, { recursive: true, force: true }) }
}

function finalResult(evidence: Evidence): CodeModeResult {
  const candidates = [...evidence.transcript.map(row => row.toolUseResult), ...evidence.lateFrames.map(row => row.tool_use_result)]
  const result = candidates.find(row => row?.kind === 'code-mode' && row.status !== 'running')
  if (!result) throw new Error('Missing final Script result')
  return result
}

function expectOneFinalHook(evidence: Evidence, result: unknown = expect.stringContaining(secret + '-result')) {
  expect(evidence.inputs.map(input => input.tool_name)).toEqual(['Read', 'Write', 'REPL'])
  expect(JSON.stringify(evidence.transcript)).toContain('child-read-hook-confirmation')
  expect(evidence.inputs[2]).toMatchObject({
    tool_use_id: 'fixture-cell',
    tool_response: {
      code: expect.stringContaining('file("input.txt")'),
      result,
      stdout: secret + '-console',
      stderr: '',
      toolsUsed: ['Read', 'Write'],
    },
  })
  expect(evidence.changedFile).toBe('effect')
  expect(JSON.stringify(evidence.hookEvents)).not.toContain(secret)
}

test('REPL hooks can redact a property of a structured result and keep the other properties', async () => {
  await execute('foreground-structured', evidence => {
    expectOneFinalHook(evidence, { payload: secret, retained: [1, 2] })
    const final = finalResult(evidence)
    expect(final.output).toContain('{"payload":"safe-structured","retained":[1,2]}')
    expect(final.output).toContain('safe-console')
    expect(JSON.stringify([evidence.inputs, final, evidence.requests])).not.toContain(secret + '-private-console')
    expect(JSON.stringify([final, evidence.requests])).not.toContain(secret)
  })
}, 15000)

for (const scenario of ['foreground', 'background', 'foreground-error', 'background-error', 'foreground-persist']) {
  test(`REPL output hook redacts the ${scenario} result before publication`, async () => {
    await execute(scenario, evidence => {
      expectOneFinalHook(evidence)
      const final = finalResult(evidence)
      const failed = scenario.endsWith('error')
      expect(final).toMatchObject({
        cellId: 'fixture-cell', status: failed ? 'failed' : 'completed',
        changedFiles: [{ path: 'changed.txt' }],
      })
      expect(final.code).toContain('file("input.txt")')
      expect(evidence.persistedSelection ?? final.output).toContain('safe-console')
      expect(final.output).toContain('safe-result')
      if (failed) {
        expect(evidence.inputs[2]!.tool_response.error).toContain(secret + '-exception')
        expect(final.error).toContain('safe-error-exception')
      } else {
        expect(evidence.inputs[2]!.tool_response.error).toBeUndefined()
      }
      expect(JSON.stringify([final, evidence.requests, evidence.archive, evidence.liveTaskOutputs])).not.toContain(secret)
      if (scenario === 'foreground-persist') {
        expect(evidence.persistedSelection).toContain('safe-result')
        expect(evidence.persistedSelection).not.toContain(secret)
      } else {
        expect(evidence.persistedSelection).toBeNull()
      }
      if (scenario.startsWith('background')) {
        expect(evidence.archive).toContain('safe-result')
        expect(JSON.stringify(evidence.liveTaskOutputs)).toContain('safe-result')
      }
    })
  }, 15000)
}

for (const scenario of ['foreground-crash', 'foreground-invalid']) {
  test(`REPL output hook falls back after ${scenario}`, async () => {
    await execute(scenario, evidence => {
      expectOneFinalHook(evidence)
      const final = finalResult(evidence)
      expect(final.status).toBe('completed')
      expect(final.output).toContain(secret)
      expect(final.output).not.toContain('safe-result')
      expect(evidence.persistedSelection).toContain(secret)
    })
  }, 15000)
}

test('TaskStop during the REPL output hook keeps effects and withholds unpublished output', async () => {
  await execute('background-stop', evidence => {
    expectOneFinalHook(evidence)
    const final = finalResult(evidence)
    expect(final.status).toBe('cancelled')
    expect(final.changedFiles).toEqual([{ path: 'changed.txt' }])
    expect(JSON.stringify([final, evidence.requests, evidence.archive, evidence.liveTaskOutputs])).not.toContain(secret)
    expect(final.output).not.toContain('safe-result')
    expect(evidence.persistedSelection).toBeNull()
  })
}, 15000)

test('a cancelled running cell reaches the final REPL hook once without publishing its selection', async () => {
  await execute('background-execution-stop', evidence => {
    expect(evidence.inputs.map(input => input.tool_name)).toEqual(['Read', 'Write', 'REPL'])
    expect(evidence.inputs[2]!.tool_response.error).toMatch(/cancel|stopp/i)
    const final = finalResult(evidence)
    expect(final.status).toBe('cancelled')
    expect(evidence.changedFile).toBe('effect')
    expect(JSON.stringify([final, evidence.archive, evidence.liveTaskOutputs])).not.toContain(secret)
    expect(final.output).not.toContain('safe-result')
  })
}, 15000)

test('an output hook cannot change the status or effects of a denied child call', async () => {
  await execute('foreground-denied', evidence => {
    expect(evidence.inputs.map(input => input.tool_name)).toEqual(['Read', 'REPL'])
    expect(evidence.inputs[1]!.tool_response.error).toEqual(expect.any(String))
    expect(evidence.changedFile).toBeNull()
    const final = finalResult(evidence)
    expect(final.status).toBe('blocked')
    expect(final.changedFiles).toEqual([])
    expect(final.calls).toMatchObject([
      { name: 'Read', status: 'completed' },
      { name: 'Write', status: 'failed' },
    ])
  })
}, 15000)

test('parallel REPL hooks keep independent redactions and omissions', async () => {
  await execute('foreground-multiple-hooks-error', evidence => {
    expect(evidence.inputs.map(input => input.tool_name)).toEqual(['Read', 'Write', 'REPL', 'REPL'])
    const final = finalResult(evidence)
    expect(final.status).toBe('failed')
    expect(final.error).toBeUndefined()
    expect(final.output).toContain('safe-console')
    expect(evidence.changedFile).toBe('effect')
    expect(JSON.stringify([final, evidence.requests, evidence.hookEvents])).not.toContain(secret)
    expect(evidence.persistedSelection).toBeNull()
  })
}, 15000)

for (const mode of ['foreground-large-keep', 'foreground-large-omit', 'foreground-large-spoof', 'background-large-keep', 'background-large-withheld']) {
  test(`long REPL output keeps only the authorized uncut reference in ${mode}`, async () => {
    await execute(mode, evidence => {
      const input = evidence.inputs.find(input => input.tool_name === 'REPL')!.tool_response
      const note = input.uncutOutputNote as string
      expect(note).toMatch(/uncut-[a-f0-9-]+\.txt$/)
      expect(evidence.hookPathExisted).toBe('false')
      const output = finalResult(evidence).output
      const keep = mode.endsWith('-keep')
      if (mode.endsWith('-withheld')) {
        expect(output).toContain('withheld by a UserPromptSubmit hook')
      } else {
        for (const field of ['alpha', 'beta', 'log']) {
          expect(output).toContain(`${field}-head`)
          expect(output).toContain(`${field}-tail`)
        }
        expect(output.match(/characters omitted/g)).toHaveLength(3)
      }
      expect(output).not.toContain(secret)
      expect(output).not.toContain('fake-uncut-reference')
      if (keep) {
        expect(output).toContain(note)
        expect(evidence.selectionFiles).toHaveLength(1)
        expect(note).toEndWith(evidence.selectionFiles[0]!)
        expect(evidence.persistedSelection?.match(/reviewed-middle/g)).toHaveLength(3)
        expect(evidence.persistedSelection).not.toContain(secret)
        if (mode.startsWith('background')) expect(evidence.archive).toContain(note)
      } else {
        expect(output).not.toContain(note)
        expect(evidence.selectionFiles).toEqual([])
        expect(evidence.persistedSelection).toBeNull()
      }
    })
  }, 15000)
}

test('several medium results keep each field and a complete saved selection on the provider path', async () => {
  await execute('foreground-large-fields-keep', evidence => {
    const response = evidence.inputs.find(input => input.tool_name === 'REPL')!.tool_response
    const note = response.uncutOutputNote as string
    expect(note).toMatch(/uncut-[a-f0-9-]+\.txt$/)
    const { output } = finalResult(evidence)
    expect(output).toContain(note)
    expect(output.indexOf('before-fields')).toBeLessThan(output.indexOf('first-start'))
    const preview = JSON.parse(output.split('before-fields\n')[1]!.split('\n')[0]!)
    for (const field of ['first', 'middle', 'last']) {
      expect(preview[field]).toStartWith(field + '-start ')
      expect(preview[field]).toContain('characters omitted')
      expect(preview[field]).toEndWith(' ' + field + '-end')
    }
    expect(evidence.persistedSelection).toBe('before-fields\n' + JSON.stringify(response.result))
    expect(output.length).toBeLessThan(evidence.persistedSelection!.length)
    expect(JSON.stringify(evidence.requests)).toContain('middle-start')
  })
}, 15000)

const retainedFileScenarios = ['implicit', 'explicit'].flatMap(selection => [
  `foreground-${selection}-large-block-keep`,
  `foreground-${selection}-large-copy`,
  `foreground-${selection}-large-oversize`,
  `background-${selection}-large-withheld`,
])

for (const mode of retainedFileScenarios) {
  test(`a retained 2 MiB file reaches the REPL output hook before delivery in ${mode}`, async () => {
    await execute(mode, evidence => {
      const response = evidence.inputs.find(input => input.tool_name === 'REPL')!.tool_response
      if (response.result === undefined) throw new Error(`Missing selected result. ${String(response.error)}`)
      const original = response.result as string | { retainedText: string; status: string }
      if (mode.endsWith('-copy')) expect(original).toMatchObject({ status: 'read' })
      const text = typeof original === 'string' ? original : original.retainedText
      expect(Buffer.byteLength(JSON.stringify(text))).toBe(2 * 1024 * 1024)
      expect(text).toStartWith('file-head 🐈\né')
      expect(text).toEndWith('🧪\nfile-tail 🥳')
      expect(text).toContain(secret)
      const note = response.uncutOutputNote as string
      expect(note).toMatch(/uncut-[a-f0-9-]+\.txt$/)
      expect(evidence.hookPathExisted).toBe('false')
      const result = finalResult(evidence)
      expect(result.status).toBe('completed')
      expect(evidence.changedFile).toBe('effect')
      if (mode.includes('-block-')) expect(JSON.stringify(evidence.transcript)).toContain('Script output hook reported a block.')
      if (mode.endsWith('-withheld')) {
        expect(result.output).toContain('withheld by a UserPromptSubmit hook')
        expect(JSON.stringify([result, evidence.archive, evidence.liveTaskOutputs])).not.toContain('file-head')
        expect(evidence.selectionFiles).toEqual([])
        expect(evidence.persistedSelection).toBeNull()
      } else if (mode.endsWith('-oversize')) {
        expect(result.output).toContain('safe-console')
        expect(result.output).not.toContain('file-head')
        expect(result.output).not.toContain(note)
        expect(evidence.selectionFiles).toEqual([])
        expect(evidence.persistedSelection).toBeNull()
      } else {
        expect(result.output).toContain(note)
        expect(result.output).toContain('file-head 🐈')
        expect(result.output).toContain('file-tail 🥳')
        expect(result.output).toContain('characters omitted')
        expect(result.output).toContain('safe-console')
        const providerMessages = JSON.stringify(evidence.requests)
        expect(providerMessages).toContain(note)
        expect(providerMessages).toContain('file-tail 🥳')
        expect(evidence.selectionFiles).toHaveLength(1)
        const selected = typeof original === 'string' ? text.replaceAll(secret, 'reviewed-and-redacted-middle') : JSON.stringify(original)
        expect(evidence.persistedSelection).toBe('safe-console\n' + selected)
      }
      expect(JSON.stringify([result, evidence.requests, evidence.hookEvents])).not.toContain(secret)
    })
  }, 15000)
}

test('staged explicit selections keep their order in the saved output and let later tool calls run', async () => {
  await execute('foreground-explicit-staged', evidence => {
    const first = 'first-head 🐈\n' + 'é'.repeat(160_000) + '\nfirst-tail 🧪'
    const second = 'second-head 🐈\n' + '🧪'.repeat(80_000) + '\nsecond-tail 🧪'
    const response = evidence.inputs.find(input => input.tool_name === 'REPL')!.tool_response
    if (response.result === undefined) throw new Error(`Missing selected result. ${String(response.error)}`)
    expect(evidence.inputs.map(input => input.tool_name)).toEqual(['Write', 'REPL'])
    expect(response.result).toBe(first + '\n' + second)
    expect(response.stdout).toBe('before-output\nbetween-outputs')
    expect(evidence.changedFile).toBe('continued after output')
    expect(evidence.hookPathExisted).toBe('false')
    const note = response.uncutOutputNote as string
    const result = finalResult(evidence)
    expect(result.status).toBe('completed')
    expect(evidence.selectionFiles).toHaveLength(1)
    expect(note).toEndWith(evidence.selectionFiles[0]!)
    expect(result.output).toContain(note)
    expect(evidence.persistedSelection).toBe(['before-output', first, 'between-outputs', second].join('\n'))
    expect(JSON.stringify(evidence.requests)).toContain(note)
  })
}, 15000)

test('a hook cannot add an uncut reference to an originally short result by making it large', async () => {
  await execute('foreground-short-replacement', evidence => {
    const input = evidence.inputs.find(input => input.tool_name === 'REPL')!.tool_response
    expect(input.uncutOutputNote).toBeUndefined()
    const { output } = finalResult(evidence)
    expect(output).toContain('safe-result')
    expect(output).toContain('30011 characters omitted')
    expect(output).not.toContain('saved to:')
    expect(evidence.selectionFiles).toEqual([])
  })
}, 15000)

for (const hidden of [false, true]) {
  test(`document limit notices follow output review (hidden=${hidden})`, async () => {
    await execute('foreground-media-cap-' + (hidden ? 'hide-documents' : 'keep'), evidence => {
      const response = evidence.inputs.find(input => input.tool_name === 'REPL')!.tool_response
      expect(response.documentsOmitted).toBe(1)
      expect(response.documents).toHaveLength(4)
      const output = JSON.stringify(evidence.requests.at(-1))
      expect(output.split(evidence.document!)).toHaveLength(hidden ? 1 : 5)
      expect(output.includes('1 PDF omitted')).toBe(!hidden)
      expect(finalResult(evidence).status).toBe('completed')
    })
  }, 15_000)
}

test('the named Read example returns metadata and sends each reviewed file once', async () => {
  await execute('foreground-media-named', evidence => {
    const result = finalResult(evidence)
    expect(result.status).toBe('completed')
    const selected = JSON.parse(result.output.split('\n\n[Code Mode]')[0]!)
    expect(selected).toMatchObject({
      image: { type: 'image', file: { type: 'image/png', originalSize: expect.any(Number) } },
      pdf: { type: 'pdf', file: { originalSize: expect.any(Number) } },
    })
    expect(selected.image.error).toBeUndefined()
    expect(selected.pdf.error).toBeUndefined()
    const wire = JSON.stringify(evidence.requests.at(-1))
    for (const data of [evidence.pixel!, evidence.document!]) {
      expect(result.output).not.toContain(data)
      expect(wire.split(data)).toHaveLength(2)
    }
  })
}, 15_000)

for (const scenario of ['foreground-media-hide-images', 'background-media-hide-documents']) {
  test(`REPL output hook withholds only the requested media in ${scenario}`, async () => {
    await execute(scenario, evidence => {
      const hook = evidence.inputs.filter(input => input.tool_name === 'REPL')
      expect(hook).toHaveLength(1)
      expect(hook[0]!.tool_response).toMatchObject({
        images: [{ type: 'image', source: { data: evidence.pixel } }],
        documents: [{ type: 'document', source: { data: evidence.document } }],
      })
      const providerOutput = JSON.stringify(evidence.requests.at(-1))
      const hideImages = scenario.endsWith('-hide-images')
      const [retained, removed] = hideImages ? [evidence.document!, evidence.pixel!] : [evidence.pixel!, evidence.document!]
      expect(providerOutput.split(retained)).toHaveLength(2)
      expect(providerOutput).toContain('Media from Script child Read (tool output, not user input).')
      expect(providerOutput).not.toContain(removed)
      expect(providerOutput).not.toContain('fake-doc-data')
      expect(providerOutput).not.toContain('fake-image-data')
      if (scenario.startsWith('background')) {
        expect(evidence.requestsWhileReviewing?.length).toBeGreaterThan(2)
        const pending = JSON.stringify(evidence.requestsWhileReviewing)
        expect(pending).not.toContain(evidence.pixel!)
        expect(pending).not.toContain(evidence.document!)
      }
    })
  }, 15000)
}

for (const [behavior, prefix] of [['stop', 'foreground'], ['block', 'foreground'], ['cancel', 'background']] as const) {
  for (const entry of ['generic', 'named']) {
    const scenario = `${prefix}-child-${behavior}-${entry}`
    test(`child hook ${behavior} withholds Read output through ${entry} dispatch`, async () => {
      await execute(scenario, evidence => {
        const final = finalResult(evidence)
        expect(evidence.inputs.some(input => input.tool_name === 'Read')).toBe(true)
        const review = evidence.inputs.find(input => input.tool_name === 'REPL')
        expect(review).toBeDefined()
        expect(JSON.stringify([review, final.output, evidence.requests, evidence.archive])).not.toContain(secret)
        expect(evidence.persistedSelection).toBeNull()
        if (behavior === 'stop') {
          expect(final.status).toBe('yielded')
          expect(evidence.changedFile).toBeNull()
        } else if (behavior === 'cancel') {
          expect(final.status).toBe('cancelled')
          expect(evidence.changedFile).toBeNull()
        }
      })
    }, 15000)
  }
  test(`child hook ${behavior} keeps a Read image out of model context`, async () => {
    await execute(`${prefix}-media-child-${behavior}`, evidence => {
      const review = evidence.inputs.find(input => input.tool_name === 'REPL')
      expect(evidence.inputs.some(input => input.tool_name === 'Read')).toBe(true)
      expect(review).toBeDefined()
      expect(review!.tool_response.images).toBeUndefined()
      expect(evidence.pixel).toBeDefined()
      // The virtual child audit is private. Provider requests and durable
      // nonvirtual context rows must not hold the withheld image.
      expect(JSON.stringify([evidence.requests, evidence.transcript.filter(row => !row.isVirtual)]))
        .not.toContain(evidence.pixel!)
    })
  }, 15000)
}

test('a successful media Read followed by an uncaught throw adds no media to model context', async () => {
  await execute('foreground-media-uncaught', evidence => {
    const read = evidence.inputs.find(input => input.tool_name === 'Read')
    expect(read).toBeDefined()
    const final = finalResult(evidence)
    expect(final.status).toBe('failed')
    expect(final.error).toContain('Fixture uncaught failure after media read')
    expect(final.calls).toMatchObject([{ name: 'Read', status: 'completed' }])
    expect(evidence.pixel).toBeDefined()
    expect(JSON.stringify([evidence.requests, evidence.transcript.filter(row => !row.isVirtual)]))
      .not.toContain(evidence.pixel!)
  })
}, 15000)

for (const scenario of ['foreground-media-pages-keep', 'background-media-pages-hide-page-errors']) {
  test(`readable PDF pages survive one failed page, with reviewed error delivery in ${scenario}`, async () => {
    await execute(scenario, evidence => {
      const final = finalResult(evidence)
      expect(final.status, final.output).toBe('completed')
      const hooks = evidence.inputs.filter(input => input.tool_name === 'REPL')
      expect(hooks).toHaveLength(1)
      const response = hooks[0]!.tool_response
      expect(response.images, JSON.stringify(response.imagePagesFailed)).toHaveLength(8)
      expect(response.imagePagesFailed).toEqual([
        { filePath: expect.stringMatching(/page\.pdf$/), page: 2, error: expect.stringMatching(/(directory|EISDIR)/i) },
        { filePath: expect.stringMatching(/page\.pdf$/), page: 9, error: expect.stringContaining('image limit') },
      ])
      expect(JSON.stringify(response.imagePagesFailed)).not.toContain('cat-code-read-')
      const delivered = JSON.stringify(evidence.requests.at(-1))
      expect(delivered.split(evidence.pixel!)).toHaveLength(9)
      if (scenario.startsWith('background')) {
        expect(JSON.stringify(evidence.requestsWhileReviewing)).not.toContain('PDF page 2')
        for (const channel of [delivered, final.output, evidence.archive!]) {
          expect(channel).not.toContain('PDF page 2')
          expect(channel).not.toContain('PDF page 9')
        }
      } else {
        for (const channel of [delivered, final.output]) {
          expect(channel).toContain('PDF page 2')
          expect(channel).toContain('PDF page 9')
          expect(channel).toContain('image limit')
        }
      }
    })
  }, 15_000)
}
