import { parse } from 'acorn'
import type { ContextualScriptGrant } from '../../utils/permissions/contextualAuthorization.js'
import type { CodeModeCall } from './codeModeDispatch.js'

export type ScriptCellSource = { cell: number; source: string }

export type ScriptCellReceipt = {
  cell: number
  children: { tool: string; line?: number; outcome: 'completed' | 'refused' | 'unknown' }[]
}

function isInertSource(source: string): boolean {
  try {
    return parse(source, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true }).body.every(node =>
      node.type === 'EmptyStatement' || (node.type === 'ExpressionStatement' && node.directive !== undefined))
  } catch {
    return false
  }
}

// Cell numbers and historical evidence are always in admission order. A
// detached cell can complete after later cells in the same interpreter.
export class ScriptReviewHistory {
  private sources: { value: ScriptCellSource; inert: boolean }[] = []
  private receipts: ScriptCellReceipt[] = []
  private active = new Map<string, ScriptCellSource>()
  private reviewing = new Set<string>()
  private cell = 0

  constructor(readonly generation: string) {}

  startCell(cellId: string, source: string): ContextualScriptGrant {
    this.active.set(cellId, { cell: ++this.cell, source })
    return { cellId, generation: this.generation, history: this }
  }

  // A covering decision cannot anticipate code introduced *after* its
  // evidence snapshot. Keep admission closed until that cell is through.
  get admissionLocked(): boolean { return this.reviewing.size > 0 }

  finishCell(
    cellId: string,
    covered: boolean,
    calls: readonly CodeModeCall[],
    completed: ReadonlySet<string>,
    permissionFailures: ReadonlyMap<CodeModeCall, string>,
  ): void {
    const current = this.active.get(cellId)!
    this.active.delete(cellId)
    this.reviewing.delete(cellId)
    const inert = isInertSource(current.source)
    if (covered) {
      // Prior coverage says nothing about what the interpreter still holds.
      this.sources = this.sources.filter(entry => !entry.inert)
    }
    if (!covered || !inert) this.sources.push({ value: current, inert })
    if (this.sources.length > 1 && this.sources.at(-2)!.value.cell > current.cell) {
      this.sources.sort((a, b) => a.value.cell - b.value.cell)
    }
    if (!calls.length) return
    this.receipts.push({
      cell: current.cell,
      children: calls.map(call => ({
        tool: call.name,
        ...(call.line === undefined ? {} : { line: call.line }),
        outcome: completed.has(call.toolUseId) ? 'completed' : permissionFailures.has(call) ? 'refused' : 'unknown',
      })),
    })
    if (this.receipts.length > 1 && this.receipts.at(-2)!.cell > current.cell) {
      this.receipts.sort((a, b) => a.cell - b.cell)
    }
  }

  reviewEvidence(cellId: string) {
    const current = this.active.get(cellId)
    if (!current) throw new Error('The Script has ended.')
    this.reviewing.add(cellId)
    const concurrent = [...this.active.values()].filter(cell => cell !== current)
    return {
      ...current,
      ...(concurrent.length && { concurrentSources: concurrent }),
      ...(this.sources.length && { earlierSources: this.sources.map(entry => entry.value) }),
      ...(this.receipts.length && { earlierCells: this.receipts.slice() }),
    }
  }
}
