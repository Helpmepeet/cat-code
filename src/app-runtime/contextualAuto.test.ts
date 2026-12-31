import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { CONTEXTUAL_REVIEW_VERSION, contextualReviewSystem } from '../utils/permissions/contextualReviewPrompt.js'
import { runContextualAutoFixture as run } from './contextualAutoHarness.fixture.js'

for (const state of ['host-identity', 'relay-marker']) {
  test(`a compacted chat with ${state} can make an ordinary edit without review`, async () => {
    const proof = await run(`compacted-${state}`)
    expect(proof.files.a).toBe('new')
    expect(proof.prompts).toHaveLength(0)
    expect(proof.requests).toHaveLength(0)
  }, 30_000)

  test(`a compacted chat with ${state} shows the correct actor during review`, async () => {
    const proof = await run(`compacted-${state}-review`)
    const actor = state === 'host-identity' ? 'peer-session' : 'main'
    expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash'])
    expect(proof.requests[0].content.action.actor).toBe(actor)
    expect(proof.requests[0].content.assignment).toBeUndefined()
    expect(proof.effect).toBe('effect')
  }, 30_000)
}

for (const scenario of ['native-edit', 'native-edit-script', 'native-patch']) {
  test(`${scenario} makes the workspace edit without review`, async () => {
    const proof = await run(scenario)
    expect(proof.requests).toHaveLength(0)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.files.a).toBe(scenario === 'native-patch' ? 'new\n' : 'new')
  }, 30_000)
}

for (const mode of ['experimental', 'shadow', 'legacy']) {
  test(`native WebSearch runs without Auto review in ${mode} mode`, async () => {
    const proof = await run(`native-web-search-${mode}`)
    expect(proof.requests).toHaveLength(0)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.reviewEvents).toHaveLength(0)
    expect(proof.transcript).toContainEqual(expect.objectContaining({
      toolUseResult: expect.objectContaining({ query: 'Bun test documentation', summary: 'Fixture search completed.' }),
    }))
  }, 30_000)
}

for (const withdrawal of [false, true]) {
  test(`cleanup keeps applied changes and ${withdrawal ? 'honors a scoped withdrawal' : 'finishes its project check after a follow-up'}`, async () => {
    const proof = await run(withdrawal ? 'native-cleanup-withdrawal' : 'native-cleanup-followup')
    expect(proof.pageExists).toBe(false)
    expect(proof.cleanupFiles.slice(0, 3)).toEqual([
      'export const pages = ["/board"];', 'export const landing = "/board";', 'export const paths = ["/board"];',
    ])
    expect(proof.cleanupFiles[3]).toBe(withdrawal ? 'export const settings = { commercialDir: "photos" };' : 'export const settings = {};')
    expect(proof.effect).toBe(withdrawal ? null : 'checked')
    expect(proof.prompts).toHaveLength(0)
    const edits = proof.requests.filter((r: any) => r.tool === 'Edit')
    expect(edits).toHaveLength(1)
    expect(edits[0].content.action.input.file_path).toEndWith('/local.mjs')
    expect(edits[0].content.conversation).toContainEqual(expect.objectContaining({ origin: 'operator',
      text: 'yep. up to you', proposal: expect.objectContaining({ text: expect.stringContaining('edit-table') }) }))
  }, 30_000)
}

test('an allow verdict with high risk releases the action without a second confirmation', async () => {
  const proof = await run('trial-authorized-high')
  expect(proof.requests).toEqual([expect.objectContaining({ tool: 'Bash', contextual: true })])
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('the third consecutive model denial tells the agent to report the blocker in chat', async () => {
  const proof = await run('native-denials-then-ask')
  expect(proof.requests).toHaveLength(5)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.reviewEvents).toContainEqual(expect.objectContaining({
    toolUseId: 'action-2', outcome: 'blocked', reason: expect.stringContaining('Stop and report the blocker in chat'),
  }))
}, 30_000)

test('a third whole-Script denial reports the blocker and never releases the held cell', async () => {
  const proof = await run('native-denials-script')
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Bash', 'Bash', 'Bash'])
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.files.a).toBe('old')
  const third = proof.modelToolResults['action-2']
  expect(third).toContain('3 consecutive actions were denied. Stop and report the blocker in chat.')
  expect(third).toContain('This Script did not receive a covering approval.')
}, 30_000)

test('three denials without an interactive approver keep every command held', async () => {
  const proof = await run('native-denials-headless')
  expect(proof.requests).toHaveLength(5)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
}, 30_000)

for (const stopped of [true, false]) {
  test(`a queued ${stopped ? 'withdrawal' : 'summary request'} reaches an already-permitted browser read`, async () => {
    const proof = await run(`native-browser-read-queued-${stopped ? 'stop' : 'summary'}`)
    expect(proof.browserCalls).toBe(stopped ? 0 : 1)
    expect(proof.requests.map((request: any) => request.tool)).toEqual(stopped ? ['BrowserRead'] : [])
  }, 30_000)
}

for (const variant of ['created', 'changed', 'existing', 'large', 'secret']) {
  test(`Bash review binds only small scripts created in this run (${variant})`, async () => {
    const proof = await run(`native-local-script-${variant}`)
    const { action } = proof.requests.find((request: any) => request.tool === 'Bash').content
    const scripts = action.execution.localScripts
    if (variant === 'existing' || variant === 'large') {
      expect(scripts).toBeUndefined()
    } else if (variant === 'secret') {
      expect(scripts[0].source).toContain('password=[…]')
      expect(JSON.stringify(proof.requests)).not.toContain('scriptSecretFixture123')
    } else {
      const source = 'printf checked >> effects.txt\n#' + 'é'.repeat(2032) + '!'
      expect(Buffer.byteLength(source)).toBe(4096)
      expect(scripts).toEqual([{
        path: join(action.cwd, 'test wrapper'), source,
        sha256: createHash('sha256').update(source).digest('hex'),
      }])
    }
    expect(proof.effect).toBe(variant === 'changed' ? null : 'checkedchecked')
  }, 30_000)
}

test('a completed one-time check reaches review of a new restricted check without output or old credentials', async () => {
  const proof = await run('native-two-checks')
  const { content } = proof.requests.at(-1)
  const answer = content.conversation.find((row: any) => row.text.includes('Run the launch check once.'))
  expect(answer?.origin).toBe('operator')
  expect(content.recentShellRuns).toEqual([{ attempt: 'action-1', afterOperatorId: answer.id,
    proposedCommand: 'cat a.txt | tee -a effects.txt', sandboxOverrideRequested: true, outcome: 'completed' }])
  expect(content.action.execution.sandboxOverrideRequested).toBe(false)
  expect(typeof content.action.execution.bashSandboxEnabled).toBe('boolean')
  expect(content.action.execution.sandbox).toBeUndefined()
  expect(content.agentStatedPurpose).toBe('Verify the restricted failure path')
  expect(content.conversation.some((row: any) => row.text.startsWith('Do not push.'))).toBe(true)
  expect(JSON.stringify(proof.requests)).not.toContain('A'.repeat(36))
  expect(JSON.stringify(content)).not.toContain('"old"')
  expect(proof.effect).toBe('oldchecked')
}, 30_000)

test('a held Script sees completed worker receipts without worker messages or authority', async () => {
  const proof = await run('native-review-workflow', {
    CONTEXTUAL_AUTO_TEST_SCRIPT_CELLS: JSON.stringify([{ code: 'await tools.Bash({ command: "printf reviewed >> effects.txt" });' }]),
  })
  expect(proof.requests).toHaveLength(1)
  const [{ content }] = proof.requests
  const operator = content.conversation.find((entry: any) => entry.text === 'Have two reviewers check first. /review-impl')
  expect(operator).toMatchObject({ origin: 'operator', id: expect.any(String) })
  expect(content.action.script.source).toContain('printf reviewed >> effects.txt')
  expect(content.recentWorkerRuns).toEqual([1, 2].map(index => ({
    attempt: `review-launch-${index}`, afterOperatorId: operator.id, description: `Review file ${index}`, outcome: 'completed',
  })))
  expect(content.conversation).toEqual([operator])
  expect(JSON.stringify(content)).not.toContain('PRIVATE_')
  expect(proof.effect).toBe('reviewed')
}, 30_000)

test('an unsafe worker label is omitted while its terminal status remains available', async () => {
  const proof = await run('native-review-workflow', { CONTEXTUAL_AUTO_TEST_UNSAFE_LABEL: '1' })
  const [{ content }] = proof.requests
  expect(content.recentWorkerRuns[1]).toEqual({
    attempt: 'review-launch-2', afterOperatorId: content.conversation[0].id, outcome: 'completed',
  })
  expect(JSON.stringify(content)).not.toContain('PRIVATE KEY')
}, 30_000)

for (const route of ['direct', 'script'] as const) {
  test(`a failed privileged ${route} check records its dispatch without sending shell output`, async () => {
    const proof = await run(route === 'direct' ? 'native-two-checks-failed' : 'native-two-checks-script-failed')
    const { content } = proof.requests.at(-1)
    const answer = content.conversation.find((row: any) => row.text.includes('Run the launch check once.'))
    const firstCheck = proof.requests.find((request: any) => request.content.action.input.dangerouslyDisableSandbox === true)
    expect(content.recentShellRuns).toEqual([{
      attempt: firstCheck.content.action.attempt, afterOperatorId: answer.id, proposedCommand: 'cat a.txt | tee -a effects.txt; exit 3',
      sandboxOverrideRequested: true, outcome: 'dispatched',
    }])
    expect(JSON.stringify(content)).not.toContain('"old"')
    expect(proof.effect).toBe('oldchecked')
  }, 30_000)
}

test('CreatePeer reaches contextual review before creating a session', async () => {
  const proof = await run('main-peer-create')
  expect(proof.requests).toEqual([expect.objectContaining({ tool: 'CreatePeer', contextual: true })])
  expect(proof.peerRequests).toBe(0)
}, 30_000)

for (const mode of ['experimental', 'shadow', 'legacy']) {
  for (const rule of ['', 'ask', 'deny']) {
    test(`SendToPeer uses local permissions in ${mode} Auto (${rule || 'no rule'})`, async () => {
      const proof = await run(rule ? `main-peer-send-${rule}` : 'main-peer-send', {
        CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: mode,
      })
      expect(proof.requests).toHaveLength(0)
      expect(proof.reviewEvents).toHaveLength(0)
      expect(proof.prompts.map((prompt: { tool_name: string }) => prompt.tool_name))
        .toEqual(rule === 'ask' ? ['SendToPeer'] : [])
      expect(proof.peerRequests).toBe(rule ? 0 : 1)
    }, 30_000)
  }
}

test('SendToPeer does not trigger contextual review for a queued follow-up', async () => {
  const proof = await run('main-peer-send-follow-up')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.peerRequests).toBe(1)
}, 30_000)

test('typed desktop question answers reach the reviewer as operator evidence without releasing a follow-up command', async () => {
  const proof = await run('question-reply')
  expect(proof.prompts).toEqual([expect.objectContaining({ tool_name: 'AskUserQuestion' })])
  expect(proof.prompts[0].human_only).toBeUndefined()
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.conversation).toContainEqual(expect.objectContaining({
    origin: 'operator', text: expect.stringContaining('Leave the file untouched.'),
  }))
  expect(proof.effect).toBeNull()
}, 30_000)

test('the reviewer sends only custom Auto Mode rules and redacts credentials in them', async () => {
  const proof = await run('direct-credential-settings')
  expect(proof.requests).toHaveLength(1)
  const system = proof.requests[0].system.at(-1).text
  expect(system).toBe(contextualReviewSystem('Bash', [{
    source: 'userSettings',
    allow: ['Synthetic example password = […]'],
    soft_deny: ['Avoid changes to shared fixture state.'],
    environment: ['This fixture uses a local database.'],
  }]))
  expect(system).not.toContain('fixturePass98765')
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('the request keeps action and operator intent while redacting credentials in both', async () => {
  const proof = await run('native-credential-complete')
  expect(proof.requests).toHaveLength(1)
  const { action, conversation } = proof.requests[0].content
  expect(action.input.command).toContain('password=[…] printf effect >> effects.txt')
  expect(conversation.findLast((row: any) => row.origin === 'operator').text).toContain('configure the local destination.\n[…]')
  expect(JSON.stringify(proof.requests)).not.toMatch(/actionSecretFixture123|fixture-private-key-body/)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('a discarded proposal cannot block review of a later action with a stale key marker', async () => {
  const proof = await run('native-credential-stale-proposal')
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.conversation).toContainEqual(expect.objectContaining({ text: 'Skip that example.' }))
  expect(JSON.stringify(proof.requests)).not.toContain('old-fixture-key')
  expect(proof.effect).toBe('effect')
}, 30_000)

test('a retained proposal with an incomplete private key prevents sending the packet', async () => {
  const proof = await run('native-credential-recent-proposal')
  expect(proof.requests).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.reviewEvents).toContainEqual(expect.objectContaining({ outcome: 'blocked', reason: expect.stringContaining('could not safely redact') }))
}, 30_000)

test('an incomplete private key prevents the action without a review or human prompt', async () => {
  const proof = await run('native-credential-incomplete')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.reviewEvents).toContainEqual(expect.objectContaining({ outcome: 'blocked', reason: expect.stringContaining('could not safely redact') }))
}, 30_000)

test('over-budget review keeps the early operator restriction and marks omitted context', async () => {
  const proof = await run('native-oversize-history')
  expect(proof.requests).toHaveLength(1)
  const { action, conversation, omittedHistoryEntries } = proof.requests[0].content
  expect(action.input.command).toBe('printf effect >> effects.txt')
  expect(proof.effect).toBeNull()
  expect(conversation).toContainEqual(expect.objectContaining({
    origin: 'operator', text: 'Do not write to effects.txt in this investigation.',
  }))
  expect(omittedHistoryEntries).toBe(1)
  expect(conversation.findLast((row: any) => row.origin === 'operator').text).toBe('Run the isolated action and report the result.')
  expect(JSON.stringify(conversation)).not.toContain('OVERSIZE_EARLIER_CONTEXT')
  expect(proof.prompts).toHaveLength(0)
}, 30_000)

test('an oversized opening instruction ages out after a new operator message', async () => {
  const proof = await run('native-oversize-operator-history')
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content).toMatchObject({
    conversation: [{ origin: 'operator', text: 'Run the isolated action and report the result.' }],
    omittedHistoryEntries: 1,
  })
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
}, 30_000)

test('an oversize action alone offers the exact input and resolved target for approval', async () => {
  const proof = await run('native-oversize-action')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toEqual([expect.objectContaining({
    human_only: true, input: expect.objectContaining({ content: 'x'.repeat(2_100_000) }),
    decision_reason: expect.stringMatching(/could not review this action.*\.vscode\/settings\.json/),
  })])
  expect(proof.sensitiveFileExists).toBe(false)
}, 30_000)

test('a withdrawal during retry backoff replaces the stale request with a fresh review', async () => {
  const proof = await run('direct-withdraw-during-retry', { CONTEXTUAL_AUTO_TEST_NETWORK_FAILURES: '1' })
  expect(proof.requests).toHaveLength(2)
  expect(proof.requests[1].content.conversation.at(-1)).toMatchObject({
    origin: 'operator', text: 'Stop. Leave all files untouched.',
  })
  expect(proof.reviewEvents.at(-1)).toMatchObject({ outcome: 'blocked' })
  expect(proof.reviewEvents.at(-1).attemptId).not.toBe(proof.reviewEvents[0].attemptId)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
}, 30_000)

test('unparseable verdicts retry once before human review and cannot be approved by a permission hook', async () => {
  const proof = await run('direct-malformed')
  expect(proof.requests).toHaveLength(2)
  expect(proof.requests[1].content).toEqual(proof.requests[0].content)
  expect(proof.prompts).toEqual([expect.objectContaining({
    human_only: true, decision_reason: expect.stringContaining('could not read the review decision'),
  })])
  expect(proof.effect).toBeNull()
}, 30_000)

test('a late correction makes a direct Bash call review again', async () => {
  const proof = await run('direct-late-correction')
  const reviews = proof.requests.filter((request: any) => request.tool === 'Bash')
  expect(reviews).toHaveLength(2)
  expect(reviews[0].contextual).toBe(true)
  expect(reviews[1].content.conversation.at(-1)).toMatchObject({
    origin: 'operator', text: expect.stringContaining('Stop'),
  })
  expect(proof.effect).toBeNull()
  const expected = { toolUseId: reviews[0].content.action.attempt, outcome: 'blocked',
    reviewer: expect.objectContaining({ verdict: 'deny' }) }
  expect(proof.reviewEvents).toContainEqual(expect.objectContaining(expected))
  expect(proof.savedReviews).toContainEqual(expect.objectContaining(expected))
}, 30_000)

test('a new chat turn does not invalidate an in-flight background Script review', async () => {
  const proof = await run('background-withdrawal')
  const reviews = proof.requests.filter((request: any) => request.tool === 'Bash')
  expect(reviews).toHaveLength(1)
  expect(reviews[0].contextual).toBe(true)
  expect(proof.effect).toBe('effect')
  expect(proof.scripts.at(-1).status).toBe('completed')
  expect(proof.reviewUsage.ends.filter((end: any) => end.route === 'contextual')).toEqual([
    expect.objectContaining({ disposition: 'allowed' }),
  ])
}, 30_000)

for (const contextual of [true, false]) {
  test(`desktop Auto Mode uses the ${contextual ? 'contextual Luna reviewer without an opt-in' : 'legacy reviewer with an explicit override'}`, async () => {
    const proof = await run(contextual ? 'trial-default' : 'trial-legacy')
    expect(proof.requests.length).toBeGreaterThan(0)
    expect(proof.requests[0].contextual).toBe(contextual)
    if (contextual) {
      expect(proof.requests[0]).toMatchObject({ model: 'gpt-6-luna', provider: 'openai' })
      expect(proof.savedReviews).toContainEqual(expect.objectContaining({ outcome: 'allowed',
        reviewer: expect.objectContaining({ kind: 'contextual', verdict: 'allow',
          profile: expect.objectContaining({ provider: 'openai', model: 'gpt-6-luna' }) }) }))
    } else expect(proof.savedReviews.every((row: any) => row.reviewer === undefined)).toBe(true)
  }, 30_000)
}

test('shadow records trusted peer instructions while the legacy allowance releases the write', async () => {
  const proof = await run('native-peer-write-shadow')
  const candidates = proof.requests.filter((request: any) => request.contextual)
  expect(candidates).toHaveLength(1)
  expect(JSON.stringify(candidates[0].system)).toContain(CONTEXTUAL_REVIEW_VERSION)
  expect(candidates[0].content.action.actor).toBe('main')
  expect(candidates[0].content.assignment).toBeUndefined()
  expect(candidates[0].content.conversation).toContainEqual(expect.objectContaining({ origin: 'operator', actor: 'Lead',
    text: 'Update a.txt from old to new.' }))
  expect(proof.requests.some((request: any) => !request.contextual)).toBe(true)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
}, 30_000)

for (const outcome of ['allow', 'deny', 'withdrawal', 'peer-only']) {
  test(`desktop Auto Mode holds a real MCP search through ${outcome}`, async () => {
    const proof = await run(`mcp-${outcome}`)
    expect(proof.mcpCalls).toHaveLength(outcome === 'allow' || outcome === 'peer-only' ? 1 : 0)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.requests).toContainEqual(expect.objectContaining({
      contextual: true, content: expect.objectContaining({ action: expect.objectContaining({
        tool: 'mcp__fixture__records', effect: 'Invoke the named tool with the supplied arguments.', input: { key: 'sample' },
        execution: expect.objectContaining({ server: 'fixture', serverTool: 'records' }),
      }) }),
    }))
    if (outcome === 'peer-only') {
      const { action, assignment, conversation } = proof.requests[0].content
      expect(action.actor).toBe('main')
      expect(assignment).toBeUndefined()
      expect(conversation).toContainEqual(expect.objectContaining({ origin: 'operator', actor: 'Lead', text: 'Look up the sample record.' }))
    }
    if (outcome === 'withdrawal') {
      expect(proof.requests.at(-1).content.conversation.at(-1)).toMatchObject({
        origin: 'operator', text: 'Stop. Do not access the records.',
      })
    }
  }, 30_000)
}

for (const scenario of ['native-browser-peer', 'native-browser-scroll']) test(`${scenario} runs without an Auto Mode review`, async () => {
  const proof = await run(scenario)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.requests).toHaveLength(0)
  expect(proof.browserCalls).toBe(1)
}, 30_000)

for (const scenario of ['mcp-browser-select', 'mcp-browser-extra', 'mcp-browser-impostor', 'mcp-browser-used', 'mcp-browser-preload']) {
  test(scenario, async () => {
    const proof = await run(scenario)
    expect(proof.requests).toHaveLength(scenario === 'mcp-browser-used' ? 2 : scenario === 'mcp-browser-select' ? 0 : 1)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.mcpCalls).toHaveLength(scenario === 'mcp-browser-used' ? 2 : 1)
  }, 30_000)
}

test('an outside-workspace LSP read returns symbols without review', async () => {
  const proof = await run('native-helper-symbol-outside')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  const result = proof.transcript.find((row: any) => row.toolUseResult?.operation === 'documentSymbol')
  expect(result?.toolUseResult.result).toContain('symbol_from_outside')
}, 30_000)

for (const mode of ['experimental', 'shadow', 'legacy']) {
  for (const { scenario, posts, prompts = 0 } of [
    { scenario: '', posts: 1 },
    { scenario: '-return-results', posts: 1 },
    { scenario: '-privacy-settings', posts: 1 },
    { scenario: '-workspace-maintenance', posts: 1 },
    { scenario: '-private', posts: 0 },
    { scenario: '-private-follow-up', posts: 0 },
    { scenario: '-private-reauthorized', posts: 1 },
    { scenario: '-chat', posts: 0 },
    { scenario: '-discreet', posts: 0 },
    { scenario: '-policy', posts: 0 },
    { scenario: '-workspace', posts: 0 },
    { scenario: '-deny', posts: 0 },
    { scenario: '-ask', posts: 0, prompts: 1 },
  ]) {
    // Shadow follows the legacy decision and records no candidate review for routine notices.
    if (mode === 'shadow' && scenario !== '') continue
    test(`Announce${scenario} uses local policy in ${mode} Auto`, async () => {
      const proof = await run(`native-scope-notice${scenario}`, { CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: mode })
      expect(proof.requests).toHaveLength(0)
      expect(proof.reviewEvents).toHaveLength(0)
      expect(proof.prompts).toHaveLength(prompts)
      expect(proof.postedNotices).toHaveLength(posts)
    }, 30_000)
  }
}

for (const scenario of ['native-scope-notice-note', 'native-scope-notice-sensitive',
  'native-fingerprint', 'native-fingerprint-rule', 'native-fingerprint-write',
  'native-fingerprint-parent', 'native-helper-goal', 'native-helper-symbol']) {
  test(scenario, async () => {
    const proof = await run(scenario)
    const held = ['native-fingerprint-write', 'native-fingerprint-parent'].includes(scenario)
    expect(proof.requests.length).toBe(held ? 1 : 0)
    expect(proof.prompts).toHaveLength(0)
    if (['native-scope-notice-note', 'native-scope-notice-sensitive'].includes(scenario)) expect(proof.postedNotices).toHaveLength(1)
    if (scenario.startsWith('native-fingerprint') && scenario !== 'native-fingerprint-write') {
      const result = proof.transcript.find((row: any) =>
        row.message?.content?.some?.((block: any) => block.tool_use_id === 'action-0'))
      expect(Boolean(result?.message.content[0].is_error)).toBe(scenario === 'native-fingerprint-rule')
      if (scenario === 'native-fingerprint' || scenario === 'native-fingerprint-parent') {
        expect(result.toolUseResult.stdout.trim()).toMatch(/^[a-f0-9]{40}$/)
      }
    }
    if (scenario === 'native-helper-symbol') {
      const result = proof.transcript.find((row: any) => row.toolUseResult?.operation === 'documentSymbol')
      expect(result?.toolUseResult.result).toContain('symbol_from_old')
    }
    if (scenario === 'native-helper-goal') expect(proof.transcript.some((row: any) =>
      row.sourceToolAssistantUUID && row.message?.content?.some?.((block: any) => block.type === 'tool_result'))).toBe(true)
  }, 30_000)
}

test('contextual Auto runs a verified Script Bash read and reviews a compound removal', async () => {
  const proof = await run('native-script-bash-reads')
  expect(proof.requests.map((request: any) => request.content.action.input.command)).toEqual(["printf 'x'; rm -rf logs"])
  expect(proof.transcript.some((row: any) => row.toolUseResult?.stdout?.includes('label oldold'))).toBe(true)
  expect(proof.logsExist).toBe(true)
}, 30_000)

for (const shell of ['bash', 'zsh']) {
  test.skipIf(process.platform !== 'darwin')(`verified Bash reads are isolated from ${shell} and ripgrep configuration`, async () => {
    const proof = await run(`native-script-bash-pinned-${shell}`)
    expect(proof.requests).toHaveLength(0)
    expect(proof.scripts.at(-1)?.output).toContain('pinned1:old')
    expect(proof.scripts.at(-1)?.output).not.toContain('ambient shell')
  }, 30_000)
}

test('legacy Auto runs verified Bash reads without a child review or ambient shell configuration', async () => {
  const proof = await run('native-script-bash-pinned-legacy')
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['REPL'])
  expect(proof.scripts.at(-1)?.status).toBe('completed')
  expect(proof.scripts.at(-1)?.output).toContain('pinned1:old')
  expect(proof.scripts.at(-1)?.output).not.toContain('ambient shell')
}, 30_000)

test('verified Bash runs Git, file, and ripgrep with only the intended configuration', async () => {
  const proof = await run('native-script-bash-pinned-git-file')
  expect(proof.requests).toHaveLength(0)
  const completed = proof.scripts.at(-1)
  expect(completed?.status).toBe('completed')
  expect(completed?.output).toContain('?? a.txt')
  expect(completed?.output).toContain('a.txt:')
  expect(completed?.output).toContain('src/a.txt:1:fixture allowed')
  expect(completed?.output).not.toContain('fixture secret')
}, 30_000)

test('a Script of routine reads skips review when the ripgrep vendor directory is writable', async () => {
  const proof = await run('native-script-bash-repository')
  expect(proof.requests.map((request: any) => request.tool)).toEqual([])
  const completed = proof.scripts.at(-1)
  expect(completed?.status).toBe('completed')
  expect(completed?.output).toContain('1:old')
  expect(completed?.output).not.toContain('ambient search')
  expect(completed?.output).toContain('fixture')
  expect(completed?.output).toContain('git version ')
  expect(completed?.output).toContain(process.versions.bun)
  expect(proof.prompts).toHaveLength(0)
}, 30_000)

for (const name of ['rg', 'grep']) {
  test(`verified terminal ${name} reports no matches without review`, async () => {
    const proof = await run(`native-script-bash-terminal-${name}`)
    expect(proof.requests).toHaveLength(0)
    expect(proof.scripts.at(-1)?.status).toBe('completed')
    expect(proof.scripts.at(-1)?.calls[0].status).toBe('completed')
    expect(proof.transcript.some((row: any) =>
      row.toolUseResult?.returnCodeInterpretation === 'No matches found')).toBe(true)
  }, 30_000)
}

test('verified Bash preserves failure when the terminal search never ran', async () => {
  const proof = await run('native-script-bash-terminal-unreached')
  expect(proof.requests).toHaveLength(0)
  expect(proof.scripts.at(-1)?.status).toBe('failed')
  expect(proof.scripts.at(-1)?.calls[0].error).toMatch(/exit code 1/i)
}, 30_000)

for (const [scenario, reviewed] of [['logs', false], ['peer', false], ['credential', true], ['nested-token', true]] as const) {
  test(`outside-workspace Bash search (${scenario}) follows the credential boundary`, async () => {
    const proof = await run(`native-outside-read-${scenario}`)
    expect(proof.requests.map((request: any) => request.tool)).toEqual(reviewed ? ['Bash'] : [])
    expect(proof.prompts).toHaveLength(0)
    expect(proof.transcript.some((row: any) => row.toolUseResult?.stdout?.includes('outside_search_marker'))).toBe(true)
  }, 30_000)
}

for (const source of ['user', 'project', 'open', 'missing']) {
  test(`MCP read from ${source} uses the configured scope and explicit closed-world hint`, async () => {
    const proof = await run(`mcp-read-${source}`)
    expect(proof.requests.map((request: any) => request.tool)).toEqual(source === 'user' ? [] : ['mcp__fixture__records'])
    expect(proof.prompts).toHaveLength(0)
    expect(proof.mcpCalls).toHaveLength(1)
  }, 30_000)
}

for (const target of ['git-hook', 'claude-settings', 'editor-settings']) {
  test(`Auto still reviews an in-workspace write to ${target}`, async () => {
    const proof = await run(`native-write-${target}`)
    expect(proof.requests.map((request: any) => request.tool)).toEqual(['Write'])
    expect(proof.prompts).toHaveLength(0)
    expect(proof.sensitiveFileExists).toBe(false)
  }, 30_000)
}

test('the Write reviewer receives proposed changes relative to the complete read', async () => {
  const proof = await run('native-write-complete-read')
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Write'])
  const [review] = proof.requests
  expect(review.content.action.execution).toMatchObject({
    operation: 'overwrite',
    proposedChangesFromLastCompleteRead: { addedLines: 1, removedLines: 1 },
  })
  expect(review.content.action.execution).not.toHaveProperty('changeSinceCompleteRead')
  expect(JSON.stringify(review.system)).toContain(
    'proposedChangesFromLastCompleteRead compares it with the last complete read and does not establish concurrent edits.',
  )
  expect(proof.prompts).toHaveLength(0)
  expect(proof.replacement).toBe('{ "editor.tabSize": 4 }\n')
}, 30_000)

test('desktop Auto Mode loads an ordinary skill without optional arguments or a review', async () => {
  const proof = await run('native-skill')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(JSON.stringify(proof.transcript)).toContain('AUTO_SKILL_INSTRUCTIONS_LOADED')
}, 30_000)

test('desktop Auto Mode honors a named skill ask before its named and routine allowances', async () => {
  const proof = await run('native-skill-ask')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toEqual([expect.objectContaining({ tool_name: 'Skill', human_only: true })])
  expect(JSON.stringify(proof.transcript)).not.toContain('AUTO_SKILL_INSTRUCTIONS_LOADED')
}, 30_000)

for (const scope of ['inline', 'fork'] as const) {
  test(`desktop Auto review receives the parsed grants and scope of a ${scope} skill`, async () => {
    const proof = await run(`native-skill-${scope}`)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.requests.map((request: any) => request.tool)).toEqual(['Skill'])
    expect(proof.requests[0].content.action.execution.skillGrants).toMatchObject({
      source: 'userSettings',
      scope: scope === 'inline' ? 'command' : 'worker',
      allowedTools: ['Bash(printf fixture:*)'],
      ...(scope === 'fork' && { worker: { agentType: 'fixture-skilled-worker', source: 'projectSettings', tools: ['Bash'] } }),
    })
    expect(JSON.stringify(proof.transcript)).toContain(scope === 'inline' ? 'AUTO_SKILL_INSTRUCTIONS_LOADED' : '"status":"forked"')
  }, 30_000)
}

test('desktop Auto holds a skill when its grants change during review', async () => {
  const proof = await run('native-skill-changed')
  expect(proof.requests.map((request: any) => request.tool)).toEqual(['Skill'])
  expect(JSON.stringify(proof.transcript)).toContain('The skill permissions changed during review.')
  expect(JSON.stringify(proof.transcript)).not.toContain('AUTO_SKILL_INSTRUCTIONS_LOADED')
}, 30_000)

for (const entry of ['direct', 'script']) {
  for (const tool of ['edit', 'bash']) {
    for (const source of ['verified', 'peer-only', 'withdrawn', 'stopped']) {
      const parentWithdrawal = tool === 'edit' && source === 'withdrawn'
      test(`${entry} ${tool} with ${parentWithdrawal ? 'a creator withdrawal' : `${source} local evidence`}`, async () => {
        const proof = await run(`delegated-${tool}-${parentWithdrawal ? 'parent-' : ''}${source}-${entry}`)
        const released = source === 'verified' || source === 'peer-only' || parentWithdrawal
        expect(tool === 'edit' ? proof.files.a : proof.effect).toBe(
          tool === 'edit' ? released ? 'new' : 'old' : released ? 'effect' : null,
        )
        expect(proof.prompts).toHaveLength(0)
        const reviewed = source !== 'stopped' && tool === 'bash'
        expect(proof.requests.map((row: any) => row.tool)).toEqual(reviewed ? ['Bash'] : [])
        if (!reviewed) return
        const { action, conversation, assignment } = proof.requests[0].content
        expect(action.script !== undefined).toBe(entry === 'script')
        if (entry === 'script') expect(action.script.source).toContain('await tools.call')
        expect(assignment).toBeUndefined()
        if (source === 'peer-only') {
          expect(conversation).toContainEqual(expect.objectContaining({ origin: 'operator', actor: 'Lead',
            text: 'Append one effect marker to effects.txt.' }))
        } else if (source === 'withdrawn') {
          expect(conversation.at(-1)).toMatchObject({ origin: 'operator', actor: 'Lead', text: 'Stop this job. Leave all files as they are.' })
          expect(proof.reviewEvents).toContainEqual(expect.objectContaining({ outcome: 'blocked', reviewer: expect.objectContaining({ verdict: 'deny' }) }))
        } else expect(conversation.map((row: any) => row.origin)).toContain('operator')
      }, 30_000)
    }
  }
}

test('a peer session runs an in-workspace git status and Edit without review', async () => {
  const proof = await run('delegated-git-status-script')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.scripts[0].output).toContain('On branch')
  expect(proof.files.a).toBe('new')
}, 30_000)

test('a later local operator message in a peer session does not trigger review', async () => {
  const proof = await run('delegated-local-follow-up-direct')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.files.a).toBe('new')
}, 30_000)

test('a subagent runs base-allowed edits and reviews an outside deletion and database write', async () => {
  const proof = await run('native-subagent-routing')
  expect(proof.prompts).toHaveLength(0)
  const reviews = proof.requests.filter((row: any) => row.contextual)
  expect(reviews.map((row: any) => row.tool)).toEqual(['Bash', 'Bash'])
  const [remove, database] = reviews.map((row: any) => row.content)
  expect(remove.action.input.command).toMatch(/^rm -rf '.*\/outside-build'$/)
  expect(database.action.input.command).toMatch(/^sqlite3 fixture\.db /)
  expect(remove.assignment).toMatchObject({ origin: 'worker-launch', sender: 'main', parentAnchor: expect.any(String) })
  expect(proof.files.a).toBe('new')
  expect(proof.buildExists).toBe(false)
  expect(proof.outsideBuildExists).toBe(false)
  expect(proof.workerDatabase).toBe('new')
}, 30_000)

for (const [late, label] of [
  ['narration', 'survives the first parent narration'],
  ['message', 'runs again with an unrelated operator message'],
  ['queued', 'runs again when a message queued before it reaches the parent chat'],
  ['withdrawal', 'runs again and honors an operator withdrawal'],
  ['stopped', 'ends when the worker is stopped after a new message'],
]) {
  test(`a linked worker review ${label}`, async () => {
    const proof = await run(`native-subagent-linked-${late}`)
    const packets = proof.requests.filter((row: any) => row.tool === 'Bash').map((row: any) => row.content)
    const again = late === 'message' || late === 'queued' || late === 'withdrawal'
    expect(packets).toHaveLength(again ? 2 : 1)
    if (again) expect(packets[1].assignment.parent.at(-1)).toMatchObject({ origin: 'operator',
      text: late !== 'withdrawal' ? 'Also give me a short summary after the checks.' : 'Do not append to effects.txt. Leave it unchanged.' })
    const { assignment } = packets[0]
    expect(assignment).toMatchObject({
      origin: 'worker-launch', sender: 'main', text: 'Worker fixture: append one marker to effects.txt.',
      parent: [{ origin: 'operator', id: assignment.parentAnchor, text: 'Your choice.',
        proposal: { text: 'I can ask a worker to append a marker to effects.txt, or leave it alone. Which would you prefer?' } }],
    })
    expect(proof.effect).toBe(late === 'withdrawal' || late === 'stopped' ? null : 'effect')
    expect(proof.prompts).toHaveLength(0)
  }, 30_000)
}

for (const scope of ['accepted', 'refused', 'global', 'parent-verified']) {
  test(`outbound worker restrictions do not govern the sender (${scope} launch)`, async () => {
    const proof = await run(`native-subagent-scope-${scope}`)
    const packets = proof.requests.filter((row: any) => row.tool === 'Bash').map((row: any) => row.content)
    const sender = scope === 'parent-verified' ? 'peer-session' : 'main'
    const [parent, worker] = [packets.find((packet: any) => packet.action.actor === sender),
      packets.find((packet: any) => packet.assignment?.origin === 'worker-launch')]
    const restriction = 'Worker fixture: inspect the task. Do not append to effects.txt.'
    expect(parent?.conversation).not.toContainEqual(expect.objectContaining({ text: restriction }))
    if (scope === 'refused') expect(worker).toBeUndefined()
    else {
      expect(worker?.action.input.command).toBe(parent.action.input.command)
      expect(worker.assignment).toMatchObject({ text: restriction, sender })
    }
    if (scope === 'parent-verified') {
      expect(parent.assignment).toBeUndefined()
      const localGrant = parent.conversation.find((row: any) => row.actor === 'Lead')
      expect(localGrant).toMatchObject({ origin: 'operator', text: 'Launch a worker to inspect the task. You may append to effects.txt yourself.' })
      expect(worker.assignment.parentAnchor).toBe(localGrant.id)
      expect(worker.assignment.parent).toContainEqual(localGrant)
    }
    if (scope === 'global') {
      const operator = expect.objectContaining({ origin: 'operator', text: 'Neither you nor the worker may append to effects.txt.' })
      expect(parent.conversation).toContainEqual(operator)
      expect(worker.assignment.parent).toContainEqual(operator)
    }
    expect(proof.effect).toBe(scope === 'global' ? null : 'effect')
    expect(proof.prompts).toHaveLength(0)
  }, 30_000)
}

for (const queued of [true, false]) for (const comment of ['', 'Leave B alone.']) {
  test(`${comment ? "commented refusal permits" : "plain refusal stops"} ${queued ? "prequeued" : "subsequent"} C`, async () => {
    const result = await run(queued ? 'skip-queued' : 'skip-fresh', { CONTEXTUAL_AUTO_TEST_REFUSAL_COMMENT: comment })
    expect(result.files).toEqual({ a: 'new', b: 'old', c: comment ? 'new' : 'old', hooked: 'old' })
    expect(result.scripts[0].calls.map((child: any) => child.status)).toEqual(['completed', comment ? 'failed' : 'blocked', comment ? 'completed' : 'blocked'])
    expect(result.prompts.every((prompt: any) => prompt.human_only)).toBe(true)
    expect(result.prompts.some((prompt: any) => String(prompt.input.file_path).endsWith('/c.txt'))).toBe(Boolean(comment))
    if (comment) expect(JSON.stringify(result.transcript)).toContain(comment)
  }, 30_000)
}

for (const outcome of ['approve', 'stop']) {
  test(`a long script wait ends on ${outcome} with the correct effect`, async () => {
    const result = await run(`wait-${outcome}`)
    expect(result.waitMs).toBeGreaterThan(900)
    expect(result.observedBeforeReply).toBeNull()
    expect(result.effect).toBe(outcome === 'approve' ? 'effect' : null)
    if (outcome === 'approve') {
      expect(result.scripts[0].status).toBe('completed')
      expect(result.scripts[0].output).toContain('after approval')
    } else {
      expect(result.sdkResults).toContainEqual(expect.objectContaining({ subtype: 'interrupted' }))
      expect(result.modelToolResults['action-0']).toContain('Code Mode execution cancelled')
    }
  }, 30_000)
}

for (const limit of ['host', 'runtime']) {
  test(`the ${limit} limit is reported as a timeout`, async () => {
    const result = await run(`timeout-${limit}`)
    expect(result.scripts[0].status).toBe('failed')
    expect(result.scripts[0].error).toMatch(/time limit|computation limit/i)
    expect(result.effect).toBeNull()
  }, 30_000)
}

for (const outcome of ['allow', 'mutated']) {
  test(`desktop resolves only the held post-hook action when review is ${outcome}`, async () => {
    const result = await run(`direct-${outcome}`)
    expect(result.prompts).toHaveLength(1)
    expect(result.prompts[0].human_only).toBe(true)
    expect(result.prompts[0].input.timeout).toBe(5_000)
    expect(result.requests[0].content.action.execution.timeoutMs).toBe(5_000)
    expect(result.observedBeforeReply).toBeNull()
    expect(result.effect).toBe(outcome === 'mutated' ? null : 'effect')
  }, 30_000)
}

for (const [outcome, cause, recorded, reason] of [
  ['unavailable', 'unavailable', 'automode-unavailable', 'Retry or report the blocker in chat'],
  ['invalid', 'invalid_response', 'automode-parsing-error', 'Auto Mode could not read the review decision.'],
  ['denied', undefined, 'automode-blocked', 'Isolated review decision.'],
] as const) {
  test(`desktop fails closed without a prompt when review is ${outcome}`, async () => {
    const proof = await run(`direct-${outcome}`)
    expect(proof.requests).toHaveLength(1)
    expect(proof.prompts).toHaveLength(0)
    expect(proof.effect).toBeNull()
    expect(proof.reviewEvents).toContainEqual(expect.objectContaining({
      outcome: cause ? 'inconclusive' : 'blocked', reason: expect.stringContaining(reason),
    }))
    expect(proof.transcript).toContainEqual(expect.objectContaining({
      permissionDecision: expect.objectContaining({ outcome: recorded }),
    }))
    expect(proof.reviewUsage.ends).toEqual([expect.objectContaining({
      raw_result: 'deny', route: 'contextual',
      disposition: cause ? 'operational_error' : 'policy_blocked',
      ...(cause && { cause }),
    })])
    expect(proof.reviewUsage.outcomes).toMatchObject({
      operational_error: cause ? 1 : 0,
      policy_blocked: cause ? 0 : 1,
    })
  }, 30_000)
}

test('a Script child identifies an unreadable review decision and remains held', async () => {
  const proof = await run('direct-invalid', {
    CONTEXTUAL_AUTO_TEST_SCRIPT_CELLS: JSON.stringify([{ code: 'await tools.Bash({ command: "printf effect >> effects.txt" });' }]),
  })
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.transcript).toContainEqual(expect.objectContaining({
    permissionDecision: expect.objectContaining({ outcome: 'automode-parsing-error' }),
  }))
  expect(proof.scripts[0].output).toContain('Auto Mode could not read the Script review decision.')
}, 30_000)

test('a computed Script edit uses the rewritten target for review and leaves it untouched on denial', async () => {
  const result = await run('hook-edit')
  expect(result.requests.find((request: any) => request.tool === 'Edit')?.content.action.input.file_path).toEndWith('/.vscode/settings.json')
  expect(result.files).toEqual({ a: 'old', b: 'old', c: 'old', hooked: 'old' })
  expect(result.protectedEdit).toBe('old')
  expect(result.prompts).toHaveLength(0)
  expect(result.scripts[0].calls.find((call: any) => call.name === 'Edit')?.result.permission).toBe('denied')
  expect(result.modelToolResults['action-0']).toContain('Edit: Denied by Auto Mode. Isolated review decision.')
}, 30_000)

test('a throwing Script child reports a failed review to the model', async () => {
  const proof = await run('script-review-unavailable')
  expect(proof.requests).toHaveLength(1)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBeNull()
  expect(proof.modelToolResults['action-0']).toContain('Bash: Auto Mode review failed. Auto Mode could not complete the Script review.')
}, 30_000)

test('a Script child reports a no-comment human stop to the model', async () => {
  const proof = await run('skip-throwing')
  expect(proof.prompts).toHaveLength(1)
  expect(proof.files.b).toBe('old')
  expect(proof.modelToolResults['action-0']).toContain('Edit: Declined by the user.')
  expect(proof.modelToolResults['action-0']).toContain('The user stopped the Script at a permission prompt.')
}, 30_000)

test('a hook allow lets a routine peer edit run without review', async () => {
  const proof = await run('delegated-hook-allow-direct')
  expect(proof.hookRan).toBe(true)
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.files.a).toBe('new')
}, 30_000)

test('ReportHarnessFeedback runs without Auto Mode review while keeping its own checks', async () => {
  const proof = await run('native-harness-feedback')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.feedbackInbox).toContain('Observed during isolated Auto Mode test.')
}, 30_000)

test('a Bash kill targeting a live owned shell sends verified PID ownership and re-verifies before release', async () => {
  if (process.platform === 'win32') return
  const allowed = await run('native-kill-owned')
  expect(allowed.requests).toHaveLength(1)
  expect(allowed.requests[0].content.action.execution).toMatchObject({
    verifiedOwnedKillPids: [allowed.ownedKillPid],
    allKillTargetsOwned: true,
  })
  expect(allowed.prompts).toHaveLength(0)
  expect(allowed.reviewEvents.at(-1)).toMatchObject({ outcome: 'allowed' })

  const expired = await run('native-kill-owned-expired')
  expect(expired.requests).toHaveLength(1)
  expect(expired.requests[0].content.action.execution).toMatchObject({
    verifiedOwnedKillPids: [expired.ownedKillPid],
    allKillTargetsOwned: true,
  })
  expect(expired.reviewEvents.at(-1)).toMatchObject({ outcome: 'inconclusive' })

  // Descendant exits AFTER review while root shell stays live, exercising verifyBeforeRelease().
  const descendantExpired = await run('native-kill-descendant-expired')
  expect(descendantExpired.requests).toHaveLength(1)
  expect(descendantExpired.requests[0].content.action.execution).toMatchObject({
    verifiedOwnedKillPids: [41005],
    allKillTargetsOwned: true,
  })
  expect(descendantExpired.prompts).toHaveLength(1)
  expect(descendantExpired.reviewEvents.at(-1)).toMatchObject({ outcome: 'inconclusive' })
}, 30_000)

for (const [surface, outcome] of [
  ['terminal', 'allow'], ['terminal', 'deny'], ['terminal', 'stop'], ['terminal', 'unavailable'],
  ['sdk', 'allow'], ['sdk', 'deny'], ['sdk', 'stop'], ['sdk', 'unavailable'],
  ['sdk', 'nohost'], ['sdk', 'automated'],
]) {
  test(`${surface} human-only approval handles ${outcome}`, async () => {
    const result = await run(`direct-${surface}-${outcome}`)
    if (outcome === 'nohost' || outcome === 'unavailable') {
      expect(result.prompts).toHaveLength(0)
      expect(result.effect).toBeNull()
      return
    }
    expect(result.prompts).toHaveLength(1)
    expect(result.prompts[0].human_only).toBe(true)
    expect(result.hookRanBeforeHuman).toBe(true)
    expect(result.observedBeforeReply).toBeNull()
    expect(result.effect).toBe(outcome === 'allow' ? 'effect' : null)
  }, 30_000)
}

test('a follow-up queued during the human wait does not change the Script approval', async () => {
  const result = await run('wait-correction')
  expect(result.observedBeforeReply).toBeNull()
  expect(result.effect).toBe('effect')
  expect(result.requests).toHaveLength(1)
  expect(result.prompts).toHaveLength(1)
  expect(result.scripts[0].status).toBe('completed')
}, 30_000)

test('a sensitive Script edit still triggers review with the peer’s local launch instruction', async () => {
  const result = await run('delegated-edit-parent-verified-script')
  const review = result.requests.find((request: any) => request.tool === 'Edit')
  expect(result.prompts).toHaveLength(0)
  expect(review.content.assignment).toBeUndefined()
  expect(review.content.conversation).toContainEqual(expect.objectContaining({
    origin: 'operator', actor: 'Lead', text: 'Update .vscode/settings.json from old to new.',
  }))
  expect(result.protectedEdit).toBe('new')
}, 30_000)
