import type { ShellSpill } from './shellSpill.js'

export type ScriptShellOutcome = {
  exitCode: number | null
  stdout: string
  stderr: string
  truncated: boolean
  truncationReason?: string
  interrupted: boolean
  note?: string
  spill?: ShellSpill
  running?: { taskId: string; outputPath: string }
}

// Keep Script-only evidence out of tool-result JSON and transcript storage.
// The normal executor publishes it only after native Bash result hooks run.
const capturedOutcomes = new WeakMap<object, ScriptShellOutcome>()
const publishedOutcomes = new WeakMap<object, ScriptShellOutcome>()
const withheldResults = new WeakSet<object>()

export function captureScriptShellOutcome(source: object, outcome: ScriptShellOutcome): void {
  capturedOutcomes.set(source, outcome)
}

export function publishScriptShellOutcome(source: object | undefined, result: object, withheld: boolean): void {
  if (withheld) {
    withheldResults.add(result)
    return
  }
  const outcome = source && capturedOutcomes.get(source)
  if (outcome) publishedOutcomes.set(result, outcome)
}

export function getScriptShellOutcome(result: unknown): ScriptShellOutcome | undefined {
  return result && typeof result === 'object' ? publishedOutcomes.get(result) : undefined
}

export function isScriptShellOutputWithheld(result: object): boolean {
  return withheldResults.has(result)
}
