import { createHash } from 'node:crypto'
import { formatPersistentUtc, type PersistentStep } from '../../utils/persistentMode.js'
import type { persistentProfile } from '../../utils/persistentMode.js'

type InputItem = Record<string, unknown>
type Anchor = { length: number; digest: string }
type Update = { anchor: Anchor; items: InputItem[]; effectiveEffort: string; persistent?: PersistentContext }
type PersistentContext = { turnId: string; deadline: number; reminder?: number }
type Reasoning = { effort?: string; summary?: string }
type RequestHistory = {
  anchor: Anchor
  baseline: string
  reasoning?: Reasoning
  effectiveEffort: string
  persistent?: PersistentContext
  updates: readonly Update[]
}
type Conversation = { attempt: symbol; history?: RequestHistory }

const MAX_CONVERSATIONS = 32
const conversations = new Map<string, Conversation>()

export function clearCodexReasoningEffortHistory(): void {
  conversations.clear()
}

function developerMessage(text: string): InputItem {
  return { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }
}

/** Anchor provider-only guidance to the surviving input prefix on full sends. */
export function prepareCodexReasoningEffort(
  key: string,
  body: Record<string, unknown>,
  defaultEffort: string,
  mode?: { step: PersistentStep; profile: NonNullable<ReturnType<typeof persistentProfile>> },
  scope: 'conversation' | 'compact' = 'conversation',
): (() => void) | undefined {
  if (!Array.isArray(body.input)) return
  const reasoning = body.reasoning as Reasoning | undefined
  const selected = reasoning?.effort ?? defaultEffort
  const input = body.input as InputItem[]
  const previous = conversations.get(key)?.history
  const attempt = Symbol()
  if (scope === 'conversation') {
    conversations.delete(key)
    conversations.set(key, { attempt, history: previous })
    if (conversations.size > MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value!)
  }

  const hash = createHash('sha256')
  let hashed = 0
  function digestThrough(length: number): string {
    while (hashed < length) hash.update(JSON.stringify(input[hashed++])).update('\0')
    return hash.copy().digest('hex')
  }
  const matches = (anchor: Anchor) =>
    anchor.length <= input.length && digestThrough(anchor.length) === anchor.digest
  let retained: RequestHistory | undefined
  if (previous && matches(previous.anchor)) {
    const mismatch = previous.updates.findIndex(({ anchor }) => !matches(anchor))
    if (mismatch < 0) {
      retained = previous
    } else if (scope === 'compact') {
      // Compaction intentionally cuts the transcript before later changes.
      // Replay only matching updates and leave the live attempt untouched.
      const updates = previous.updates.slice(0, mismatch)
      const last = updates.at(-1)
      retained = {
        ...previous,
        updates,
        effectiveEffort: last?.effectiveEffort ?? previous.baseline,
        persistent: last?.persistent,
      }
    }
  }
  const baseline = retained?.baseline ?? selected
  const baselineReasoning = retained ? retained.reasoning : reasoning
  const items: InputItem[] = []
  let persistent: PersistentContext | undefined
  const prior = retained?.persistent
  if (mode) {
    const { step, profile } = mode
    const newTurn = step.turnId !== prior?.turnId
    const remind = step.now !== undefined &&
      (newTurn || prior?.reminder === undefined || step.now - prior.reminder >= 1000)
    persistent = {
      turnId: step.turnId,
      deadline: step.deadline,
      reminder: remind ? step.now : prior?.reminder,
    }
    if (remind) {
      items.push(developerMessage(`<current_time_reminder>It is ${formatPersistentUtc(step.now!)}.</current_time_reminder>`))
    }
    if (!prior) items.push(developerMessage(`<persistent_mode>\n${profile.instructions}\n</persistent_mode>`))
    const deadline = `The task deadline is ${formatPersistentUtc(step.deadline)}.`
    if (newTurn) {
      items.push(developerMessage(`<developer_instructions>\n${profile.budgetInstructions}\n\n${deadline}\n</developer_instructions>`))
    } else if (prior.deadline !== step.deadline) {
      items.push(developerMessage(`<developer_instructions>\n${deadline} This replaces the previous task deadline.\n</developer_instructions>`))
    }
  } else if (prior) {
    items.push(developerMessage('<persistent_mode>The previous Persistent mode instructions and deadline no longer apply.</persistent_mode>'))
  }
  if ((retained?.effectiveEffort ?? baseline) !== selected) {
    items.push({ type: 'configuration_update', reasoning: { effort: selected } })
  }

  const originalUpdates = retained?.updates ?? []
  const anchor = { length: input.length, digest: digestThrough(input.length) }
  const updates = items.length
    ? [...originalUpdates, { anchor, items, effectiveEffort: selected, persistent }]
    : originalUpdates
  if (updates.length) {
    const configuredInput: InputItem[] = []
    let start = 0
    for (const update of updates) {
      while (start < update.anchor.length) configuredInput.push(input[start++]!)
      configuredInput.push(...update.items)
    }
    while (start < input.length) configuredInput.push(input[start++]!)
    body.input = configuredInput
  }
  if (baselineReasoning) {
    body.reasoning = { ...(reasoning ?? baselineReasoning), effort: baseline }
  } else {
    delete body.reasoning
  }

  if (scope === 'compact') return
  return () => {
    if (conversations.get(key)?.attempt !== attempt) return
    conversations.set(key, {
      attempt,
      history: { anchor: retained?.anchor ?? anchor, baseline, reasoning: baselineReasoning, effectiveEffort: selected, persistent, updates },
    })
  }
}
