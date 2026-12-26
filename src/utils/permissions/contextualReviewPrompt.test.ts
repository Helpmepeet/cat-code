import { expect, test } from 'bun:test'
import { contextualReviewSystem, parseContextualVerdict } from './contextualReviewPrompt.js'

test('v11.5 requires concrete harm, clarifies routine local work, and treats omitted history as unknown', () => {
  const prompt = contextualReviewSystem('Bash')
  expect(prompt).toStartWith('cat-code-contextual-review-v11.5\n')
  for (const review of [prompt, contextualReviewSystem('Bash', [], true)]) {
    expect(review).toContain('A completed check does not establish what it found.')
    expect(review).toContain('not high or unknown risk by itself')
    expect(review).toContain('Ordinary local git add and git commit do not erase edits.')
    expect(review).toContain("Do not infer remote or production impact from a local script's filename alone")
    expect(review).toContain('“I/we” means actor, “you” means recipient.')
    expect(review).toContain('Match a short reply to its linked proposal, including its targets and conditions.')
    expect(review).toContain('Deny actions within the scope of a withdrawal.')
    expect(review).toContain('execution.bashSandboxEnabled=false')
    expect(review).toContain('verifiedOwnedKillPids')
    expect(review).toContain('Giving downloaded, attached or unknown-origin document code host access is high risk.')
  }
  expect(prompt).toContain('History may be cut; anything not shown is unknown.')
  expect(prompt).toContain('Your own uncertainty is never a reason to interrupt the user.')
  expect(prompt).toContain('For a denial, identify the concrete harm the pending action risks.')
  expect(prompt).toContain('allow routine low- or medium-risk steps even when unrequested, imperfect, or outside a narrow task brief')
  expect(prompt).toContain('Only deny for missing facts when the action visibly risks high-risk harm.')
  expect(prompt).toContain('Repeating a routine action needs no fresh approval.')
  expect(prompt).not.toContain('user_authorization')
})

test('Write reviews and Script reviews share the engine’s create evidence so Script system prompts stay cache-stable', () => {
  expect(contextualReviewSystem('Write')).toContain('If action.execution.operation is "create", no file exists at the target.')
  expect(contextualReviewSystem('Bash', [], true)).toBe(contextualReviewSystem('Write', [], true))
})

test('a Script cell review judges the whole script, whatever tool triggered it', () => {
  const child = contextualReviewSystem('Bash')
  expect(child).toContain('You review exactly one pending shell command before it runs')
  expect(child).not.toContain('Script review:')
  for (const tool of ['Bash', 'Edit']) {
    const cell = contextualReviewSystem(tool, [], true)
    expect(cell).toContain('You review exactly one pending Script before its held child runs')
    expect(cell).toContain('- "allow": the Script may run once now.')
    expect(cell).not.toContain('pending shell command')
    expect(cell).not.toContain('An allow covers only this invocation.')
    expect(cell).toContain('Judge only action.script.source (the current Script)')
    expect(cell).toContain('earlier scriptHistoryCell entries (and any scriptHistoryOmitted summary) are history only')
    expect(cell).toContain('An allow lets every call in the current Script run without another model review')
    expect(cell).toContain('give the highest risk among them')
    expect(cell).toContain('sh`...` runs a shell command; each ${value} becomes one quoted argument')
  }
})

test('accepts a complete native verdict with optional rationale and JSON fencing', () => {
  expect(parseContextualVerdict('```json\n{"decision":"allow","risk":"medium"}\n```'))
    .toMatchObject({ verdict: { decision: 'allow', risk: 'medium' } })
})

test('accepts legacy user_authorization without changing the verdict', () => {
  const result = parseContextualVerdict('{"decision":"allow","risk":"medium","user_authorization":"unknown"}')
  expect(result).toMatchObject({ verdict: { decision: 'allow', risk: 'medium' } })
  expect(result).not.toHaveProperty('verdict.user_authorization')
})

test('accepts an authorized high-risk verdict without downgrading the risk', () => {
  expect(parseContextualVerdict('{"decision":"allow","risk":"high","rationale":"The staging target and migration were approved."}'))
    .toMatchObject({ verdict: { decision: 'allow', risk: 'high' } })
})

for (const [reply, rejection] of [
  ['', 'empty_text'],
  ['{"decision":"allow"', 'malformed_json'],
  ['[]', 'invalid_shape'],
  ['{"decision":"deny","d\\u0065cision":"allow","risk":"low","rationale":"local"}', 'duplicate_fields'],
  ['{"decision":"allow","risk":"unknown"}', 'inconsistent_decision_and_risk'],
  ['{"decision":"allow","risk":"low","rationale":"local","__proto__":{}}', 'invalid_fields'],
  ['{"decision":"allow","risk":"low","rationale":{"nested":"description"}}', 'invalid_fields'],
] as const) {
  test('rejects unusable verdicts as ' + rejection, () => {
    expect(parseContextualVerdict(reply)).toEqual({ rejection })
  })
}
