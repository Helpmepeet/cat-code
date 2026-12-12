import { createHash } from 'node:crypto'

type InputItem = Record<string, unknown>
type Anchor = { length: number; digest: string }
type EffortUpdate = { anchor: Anchor; effort: string }
type EffortHistory = {
  anchor: Anchor
  baseline: string
  reasoning?: { effort?: string; summary?: string }
  updates: readonly EffortUpdate[]
}

const MAX_CONVERSATIONS = 32
const histories = new Map<string, EffortHistory>()
let historyGeneration = 0

export function clearCodexReasoningEffortHistory(): void {
  histories.clear()
  historyGeneration++
}

/**
 * Keep the first request's effort and reinsert harness-authored updates at
 * their original input boundaries. Match the surviving prefix before replay
 * so a rewind, context replacement, or compaction can establish a new pin.
 */
export function prepareCodexReasoningEffort(
  key: string,
  body: Record<string, unknown>,
  defaultEffort: string,
): (() => void) | undefined {
  if (!Array.isArray(body.input)) return
  const reasoning = body.reasoning as EffortHistory['reasoning']
  const selected = reasoning?.effort ?? defaultEffort
  const input = body.input as InputItem[]
  const previous = histories.get(key)
  const generation = historyGeneration
  const hash = createHash('sha256')
  let hashed = 0
  function digestThrough(length: number): string {
    while (hashed < length) hash.update(JSON.stringify(input[hashed++])).update('\0')
    return hash.copy().digest('hex')
  }
  const matches = (anchor: Anchor) =>
    anchor.length <= input.length && digestThrough(anchor.length) === anchor.digest
  const retained = previous && matches(previous.anchor) &&
    previous.updates.every(({ anchor }) => matches(anchor))
    ? previous
    : undefined
  const baseline = retained?.baseline ?? selected
  const baselineReasoning = retained ? retained.reasoning : reasoning
  const updates = retained?.updates ?? []
  const changed = (updates.at(-1)?.effort ?? baseline) !== selected
  const nextUpdates = changed
    ? [...updates, { anchor: { length: input.length, digest: digestThrough(input.length) }, effort: selected }]
    : updates
  if (nextUpdates.length) {
    const configuredInput: InputItem[] = []
    let start = 0
    for (const { anchor, effort } of nextUpdates) {
      while (start < anchor.length) configuredInput.push(input[start++]!)
      configuredInput.push({ type: 'configuration_update', reasoning: { effort } })
    }
    while (start < input.length) configuredInput.push(input[start++]!)
    body.input = configuredInput
  }
  if (baselineReasoning) {
    // The summary option can change independently of effort.
    body.reasoning = { ...(reasoning ?? baselineReasoning), effort: baseline }
  } else {
    delete body.reasoning
  }
  // If an anchor mismatched, the hash has still consumed an exact prefix of
  // this input, so it can be extended to anchor the fresh context.
  const next = retained && !changed
    ? retained
    : {
        anchor: retained?.anchor ?? { length: input.length, digest: digestThrough(input.length) },
        baseline,
        reasoning: baselineReasoning,
        updates: nextUpdates,
      }
  return () => {
    // An older concurrent completion must not replace a newer committed pin.
    if (generation !== historyGeneration || histories.get(key) !== previous) return
    histories.delete(key)
    histories.set(key, next)
    if (histories.size > MAX_CONVERSATIONS) histories.delete(histories.keys().next().value!)
  }
}
